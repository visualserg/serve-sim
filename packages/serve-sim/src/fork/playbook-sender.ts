// fork: the one connection a playbook take sends its input over. Frames go
// out on their own schedule (a timer to within 2 ms, then a spin), so a
// stroke keeps the speed its points were written with. Begin and end frames
// carry delivery acks when the server offers them; a finger left down by any
// failure is lifted before the error surfaces.

import WebSocket from "ws";
import type { SimulatorOrientation } from "../client/types";
import { displayTouchToRaw } from "../touch-remap";
import type { TouchFrame } from "./playbook-geometry";

const TAG_TOUCH = 0x03;
const TAG_BUTTON = 0x04;
const TAG_INPUT_ACK = 0x84;
/** How long a delivery report may take, as `serve-sim tap` allows. */
export const ACK_TIMEOUT_MS = 4_000;
/** The timer sleeps until this close to a frame, then spins. */
const SPIN_MS = 2;

export interface HidLinkOptions {
  wsUrl: string;
  headers?: Record<string, string>;
  /** The server reports delivery of frames carrying an `ack` id. */
  inputAck: boolean;
  /** Landscape remap, as the CLI applies it; undefined sends as-is. */
  orientation?: SimulatorOrientation;
  /** Each frame as it went out, with the host clock (ms since epoch). */
  onSent?: (frame: TouchFrame, wallMs: number) => void;
}

export interface PlayReport {
  /** How late the latest frame went out, ms: a stall the movie may show as a jump. */
  lateMs: number;
  /** Moves left out to catch up after a stall, rather than sent in a burst. */
  skipped: number;
}

export interface HidLink {
  /** Send the frames at their times (ms from the call); resolves once the last is delivered. */
  play(frames: TouchFrame[], signal?: AbortSignal): Promise<PlayReport>;
  button(name: string): Promise<void>;
  /** Lift the finger if a frame left it down. Safe to call any time. */
  release(): void;
  close(): void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function openHidLink(options: HidLinkOptions): Promise<HidLink> {
  const ws = new WebSocket(options.wsUrl, { headers: options.headers });
  ws.binaryType = "arraybuffer";
  const pending = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
  let nextAck = 0;
  let down: TouchFrame | null = null;
  let closedError: Error | null = null;

  const failAll = (error: Error) => {
    closedError ??= error;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };

  ws.on("message", (data: ArrayBuffer | Buffer) => {
    const bytes = Buffer.from(data as ArrayBuffer);
    if (bytes[0] !== TAG_INPUT_ACK) return;
    let reply: { ack?: unknown; ok?: unknown; error?: unknown };
    try { reply = JSON.parse(bytes.subarray(1).toString()); } catch { return; }
    if (typeof reply.ack !== "number") return;
    const waiter = pending.get(reply.ack);
    if (!waiter) return;
    pending.delete(reply.ack);
    if (reply.ok === true) waiter.resolve();
    else waiter.reject(new Error(typeof reply.error === "string" && reply.error ? reply.error : "the simulator did not take the input"));
  });
  ws.on("close", () => failAll(new Error("serve-sim closed the input connection")));

  const send = (tag: number, payload: object, ack: boolean): Promise<void> | null => {
    if (closedError) throw closedError;
    let delivered: Promise<void> | null = null;
    let body: object = payload;
    if (ack && options.inputAck) {
      const id = ++nextAck;
      body = { ...payload, ack: id };
      delivered = new Promise<void>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`no delivery confirmation within ${ACK_TIMEOUT_MS / 1000}s`));
        }, ACK_TIMEOUT_MS).unref?.();
      });
      // A report nobody awaits yet must not surface as an unhandled rejection.
      delivered.catch(() => {});
    }
    const json = Buffer.from(JSON.stringify(body));
    ws.send(Buffer.concat([Buffer.from([tag]), json]));
    return delivered;
  };

  const sendTouch = (frame: TouchFrame, ack: boolean) => {
    const raw = displayTouchToRaw({ type: frame.type, x: frame.x, y: frame.y }, options.orientation);
    const delivered = send(TAG_TOUCH, raw, ack);
    down = frame.type === "end" ? null : frame;
    options.onSent?.(frame, Date.now());
    return delivered;
  };

  const link: HidLink = {
    async play(frames, signal) {
      const start = performance.now();
      const reports: Array<Promise<void>> = [];
      let failure: Error | null = null;
      let lateMs = 0;
      let skipped = 0;
      try {
        for (let i = 0; i < frames.length; i++) {
          const frame = frames[i]!;
          if (signal?.aborted) throw new Error("stopped");
          const wait = frame.at - (performance.now() - start);
          if (wait > SPIN_MS) await sleep(wait - SPIN_MS);
          while (performance.now() - start < frame.at) { /* spin the last ms */ }
          if (signal?.aborted) throw new Error("stopped");
          // A begin the device refused fails the drag before more moves go out.
          if (failure) throw failure;
          const elapsed = performance.now() - start;
          // Counted before any skip: right after a stall the frame in hand is
          // as late as the stall was long.
          lateMs = Math.max(lateMs, elapsed - frame.at);
          // Woken late (the host was busy): a move whose successor is already
          // due is left out, so the finger catches up in one step instead of
          // replaying the stall as a burst the app would show as a jump.
          const next = frames[i + 1];
          if (frame.type === "move" && next && elapsed >= next.at) { skipped++; continue; }
          const report = sendTouch(frame, frame.type !== "move");
          if (report) {
            reports.push(report);
            report.catch((e: Error) => { failure ??= e; });
          }
        }
        await Promise.all(reports);
        return { lateMs: Math.round(lateMs), skipped };
      } catch (error) {
        link.release();
        throw error;
      }
    },
    async button(name) {
      await send(TAG_BUTTON, { button: name }, true);
    },
    release() {
      if (!down || ws.readyState !== WebSocket.OPEN) return;
      try { sendTouch({ ...down, type: "end" }, false); } catch { /* the socket is gone; nothing holds the finger */ }
    },
    close() {
      link.release();
      ws.close();
    },
  };

  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve(link));
    ws.once("error", (error) => reject(new Error(`could not connect to serve-sim at ${options.wsUrl}: ${error.message}`)));
  });
}
