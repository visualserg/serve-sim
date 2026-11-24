import { afterEach, describe, expect, test } from "bun:test";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import type { AddressInfo } from "net";
import { openHidLink, type HidLink } from "../fork/playbook-sender";
import type { TouchFrame } from "../fork/playbook-geometry";

interface Received {
  tag: number;
  body: Record<string, unknown>;
  at: number;
}

/** A stand-in for the helper's HID socket: records frames, answers acks. */
async function fakeServer(answer: (body: Record<string, unknown>) => boolean | null = () => true) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const received: Received[] = [];
  let socket: ServerSocket | null = null;
  const t0 = performance.now();
  wss.on("connection", (ws) => {
    socket = ws;
    ws.on("message", (data: Buffer) => {
      const body = JSON.parse(data.subarray(1).toString());
      received.push({ tag: data[0]!, body, at: performance.now() - t0 });
      if (typeof body.ack === "number") {
        const ok = answer(body);
        if (ok !== null) ws.send(Buffer.concat([Buffer.from([0x84]), Buffer.from(JSON.stringify({ ack: body.ack, ok }))]));
      }
    });
  });
  const port = (wss.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/helper/X/ws`,
    received,
    closeClient: () => socket?.close(),
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

const drag: TouchFrame[] = [
  { at: 0, type: "begin", x: 0.1, y: 0.1 },
  { at: 40, type: "move", x: 0.2, y: 0.2 },
  { at: 80, type: "move", x: 0.3, y: 0.3 },
  { at: 120, type: "end", x: 0.3, y: 0.3 },
];

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup.reverse()) await f();
  cleanup = [];
});

async function setup(answer?: (body: Record<string, unknown>) => boolean | null, inputAck = true) {
  const server = await fakeServer(answer);
  const sent: TouchFrame[] = [];
  const link: HidLink = await openHidLink({ wsUrl: server.url, inputAck, onSent: (f) => sent.push(f) });
  cleanup.push(() => server.close(), () => link.close());
  return { server, link, sent };
}

const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe("openHidLink", () => {
  test("frames go out in order, on time, with acks only on begin and end", async () => {
    const { server, link } = await setup();
    expect(await link.play(drag)).toEqual({ lateMs: expect.any(Number) });
    const touches = server.received.filter((r) => r.tag === 0x03);
    expect(touches.map((r) => r.body.type)).toEqual(["begin", "move", "move", "end"]);
    expect(touches.map((r) => typeof r.body.ack)).toEqual(["number", "undefined", "undefined", "number"]);
    expect(touches[1]!.body).toEqual({ type: "move", x: 0.2, y: 0.2 });
    const span = touches[3]!.at - touches[0]!.at;
    expect(span).toBeGreaterThan(110);
    expect(span).toBeLessThan(160);
  });

  test("a refused begin stops the drag and lifts the finger", async () => {
    const { server, link } = await setup((body) => body.type !== "begin");
    const long: TouchFrame[] = [drag[0]!, ...Array.from({ length: 20 }, (_, i) => ({ at: 20 + i * 10, type: "move" as const, x: 0.5, y: 0.5 })), { at: 300, type: "end", x: 0.5, y: 0.5 }];
    await expect(link.play(long)).rejects.toThrow("the simulator did not take the input");
    await waitFor(() => server.received.some((r) => r.body.type === "end"));
    const types = server.received.map((r) => r.body.type);
    expect(types.at(-1)).toBe("end");
    expect(types.filter((t) => t === "move").length).toBeLessThan(20);
  });

  test("stopping mid-drag lifts the finger where it was", async () => {
    const { server, link } = await setup();
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    await expect(link.play(drag, abort.signal)).rejects.toThrow("stopped");
    await waitFor(() => server.received.some((r) => r.body.type === "end"));
    expect(server.received.at(-1)!.body).toEqual({ type: "end", x: 0.2, y: 0.2 });
  });

  test("a lost connection fails the drag instead of waiting forever", async () => {
    const { server, link } = await setup(() => null);
    setTimeout(() => server.closeClient(), 60);
    await expect(link.play(drag)).rejects.toThrow("serve-sim closed the input connection");
  });

  test("without acks on the server, frames are sent bare and nothing is awaited", async () => {
    const { server, link } = await setup(undefined, false);
    await link.play(drag);
    await waitFor(() => server.received.length === 4);
    expect(server.received.every((r) => r.body.ack === undefined)).toBe(true);
  });

  test("after a stall the gesture pauses and goes on along the same path, with no burst", async () => {
    const { server, link } = await setup();
    const frames: TouchFrame[] = [
      { at: 0, type: "begin", x: 0, y: 0.5 },
      ...Array.from({ length: 30 }, (_, i) => ({ at: (i + 1) * 1000 / 60, type: "move" as const, x: (i + 1) / 31, y: 0.5 })),
      { at: 31 * 1000 / 60, type: "end", x: 1, y: 0.5 },
    ];
    // The host is busy for 150 ms early in the drag.
    setTimeout(() => { const until = performance.now() + 150; while (performance.now() < until) { /* busy */ } }, 40);
    const report = await link.play(frames);
    expect(report.lateMs).toBeGreaterThan(90);
    await waitFor(() => server.received.some((r) => r.body.type === "end"));
    const touches = server.received.filter((r) => r.tag === 0x03);
    // Every point of the path went out, in order.
    expect(touches.map((r) => r.body.x)).toEqual(frames.map((f) => f.x));
    // After the stall they keep their spacing: no two moves back to back.
    const after = touches.slice(5).map((r) => r.at);
    const gaps = after.slice(1).map((t, i) => t - after[i]!);
    expect(Math.min(...gaps.slice(0, -1))).toBeGreaterThan(8);
  });

  test("a button press is acknowledged", async () => {
    const { server, link } = await setup();
    await link.button("home");
    expect(server.received[0]!.tag).toBe(0x04);
    expect(server.received[0]!.body.button).toBe("home");
  });

  test("release with no finger down sends nothing", async () => {
    const { server, link } = await setup();
    await link.play(drag);
    link.release();
    await new Promise((r) => setTimeout(r, 30));
    expect(server.received.filter((r) => r.body.type === "end")).toHaveLength(1);
  });
});
