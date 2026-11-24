// fork: one recorded take of a playbook. Each take gets its own folder under
// `<playbook>/out/`, laid out like a toolbar capture so the fork's overlay
// script can burn the touches in:
//
//   out/take-2026-11-24-01-23-45/
//     take-2026-11-24-01-23-45.mp4               the native recording
//     take-2026-11-24-01-23-45.index.jsonl       its index (frames, input events)
//     take-2026-11-24-01-23-45-with-cursor.mp4   the same with a circle on each touch
//     steps.jsonl                                every step's span in movie seconds
//     pointer-track.json                         the touches, for the overlay
//     play.log
//
// A take that fails keeps its files, in a folder whose name ends in -failed.

import { spawnSync } from "child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { recordingUrlForWsUrl, RECORDING_SUMMARY_HEADER } from "../recording";
import { splitRecordingSummary } from "../recording-index";
import { saveRecordingBody } from "../record-file";
import type { PlaybookServer } from "./playbook-cli";
import type { Playbook } from "./playbook-format";
import type { TouchFrame } from "./playbook-geometry";
import type { RunResult, StepRecord } from "./playbook-run";
import { cursorMovieName, type PointerSample, type PointerTrack } from "./pointer-track-format";

/**
 * How long the app takes to show a touch: the drawn finger is placed this much
 * later than the touch went out, so it sits on what the touch moved rather
 * than ahead of it. Measured 2026-11-24 on a Flutter debug build (iOS 27
 * simulator, recording at 60 fps): a before/after divider swept at up to
 * ~1500 pt/s trailed the finger by about 30 ms; shifted by that, finger and
 * divider were 8 pt apart on average instead of 21 (50 at the fast parts).
 */
export const DISPLAY_LATENCY_MS = 30;

/** Still frames before the first step and after the last, so a take never starts or ends mid-motion. */
export const LEAD_IN_MS = 500;
export const LEAD_OUT_MS = 700;

const pad = (n: number) => String(n).padStart(2, "0");

/** `take-2026-11-24-01-23-45`, in local time like the toolbar's captures. */
export function takeName(date: Date): string {
  return `take-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

/** A folder name not yet taken under `parent`. */
export function uniqueTakeDir(parent: string, name: string, exists: (path: string) => boolean = existsSync): string {
  let candidate = join(parent, name);
  for (let i = 2; exists(candidate) || exists(`${candidate}-failed`); i++) candidate = join(parent, `${name}_${i}`);
  return candidate;
}

interface IndexHeader {
  rotation?: number;
  width?: number;
  height?: number;
  clock?: { originWall?: string };
}

/** The header line of a recording index, if the text has one. */
export function indexHeader(text: string): IndexHeader | null {
  const first = text.slice(0, text.indexOf("\n") === -1 ? undefined : text.indexOf("\n"));
  try {
    const line = JSON.parse(first) as { type?: string } & IndexHeader;
    return line.type === "header" ? line : null;
  } catch {
    return null;
  }
}

export interface SentTouch {
  frame: TouchFrame;
  wallMs: number;
}

/** The pointer travels between touches in at least this long (ms), plus HOVER_MS_PER_WIDTH per screen width. */
export const HOVER_MIN_MS = 220;
export const HOVER_MS_PER_WIDTH = 450;
export const HOVER_MAX_MS = 700;
/** A press shorter than this is drawn pressed this long, so a 40 ms tap shows as a click. */
export const PRESS_MIN_MS = 120;
/** Where the pointer waits before the first touch. */
const POINTER_HOME: [number, number] = [0.5, 0.55];

const easeInOut = (u: number) => (u < 0.5 ? 4 * u ** 3 : 1 - (-2 * u + 2) ** 3 / 2);

interface Touch {
  begin: number;
  end: number;
  frames: Array<{ t: number; x: number; y: number }>;
}

/** The sent frames grouped into touches, times on the track's clock. */
function touchesOf(sent: SentTouch[], startWallMs: number): Touch[] {
  const touches: Touch[] = [];
  let current: Touch | null = null;
  for (const { frame, wallMs } of sent) {
    const t = Math.max(0, wallMs - startWallMs);
    if (frame.type === "begin" || !current) {
      current = { begin: t, end: t, frames: [] };
      touches.push(current);
    }
    current.frames.push({ t, x: frame.x, y: frame.y });
    current.end = t;
    if (frame.type === "end") current = null;
  }
  return touches;
}

/**
 * The pointer for the overlay, on screen the whole take, as a mouse is on
 * the preview page: it waits, travels to where the next touch lands (easing
 * in and out along a slight arc, arriving as the touch begins), is drawn
 * pressed while the touch is down, and stays where it lifted. Only the
 * touches are real input; the travel between them is drawn, not sent.
 * `aspect` is the screen's height over its width, so distances are true.
 */
export function pointerEvents(sent: SentTouch[], startWallMs: number, aspect = 874 / 402): PointerSample[] {
  const events: PointerSample[] = [];
  const at = (t: number, x: number, y: number, e: "move" | "down" | "up" = "move"): void => {
    events.push(e === "move" ? { t, e, x, y, over: true, alt: false } : { t, e, x, y, over: true, alt: false, b: 0 });
  };
  let [x, y] = POINTER_HOME;
  let free = 0;
  at(0, x, y);
  const tick = 1000 / 60;
  for (const touch of touchesOf(sent, startWallMs)) {
    const first = touch.frames[0]!;
    const dx = first.x - x;
    const dy = first.y - y;
    const distance = Math.hypot(dx, dy * aspect);
    const room = touch.begin - free;
    const travel = Math.min(room, Math.min(HOVER_MAX_MS, HOVER_MIN_MS + HOVER_MS_PER_WIDTH * distance));
    if (distance > 0 && travel > 0) {
      // A slight arc, bowed to one side of the straight line.
      const bow = 0.08 * distance;
      const nx = -dy * aspect / (distance || 1);
      const ny = dx / aspect / (distance || 1);
      const start = touch.begin - travel;
      at(start, x, y);
      const steps = Math.max(1, Math.round(travel / tick));
      for (let k = 1; k < steps; k++) {
        const u = k / steps;
        const e = easeInOut(u);
        const arc = Math.sin(Math.PI * u) * bow;
        at(start + u * travel, x + dx * e + nx * arc, y + dy * e + ny * arc);
      }
    }
    at(touch.begin, first.x, first.y, "down");
    for (const f of touch.frames.slice(1)) at(f.t, f.x, f.y);
    const last = touch.frames[touch.frames.length - 1]!;
    const up = Math.max(touch.end, touch.begin + PRESS_MIN_MS);
    at(up, last.x, last.y, "up");
    [x, y] = [last.x, last.y];
    free = up;
  }
  return events.sort((a, b) => a.t - b.t);
}

/** Steps as JSON lines, with their spans in movie seconds. */
export function stepLines(playbook: Playbook, records: StepRecord[], originWallMs: number | null): string {
  const seconds = (ms: number) => (originWallMs === null ? null : Math.round((ms - originWallMs)) / 1000);
  return records.map((r) => JSON.stringify({
    step: r.index + 1,
    type: r.type,
    ...(r.note ? { note: r.note } : {}),
    start: seconds(r.startedAt),
    end: seconds(r.endedAt),
    ...(r.error ? { error: r.error } : { ok: true }),
    ...(r.lateMs !== undefined ? { stalledMs: r.lateMs } : {}),
    ...(playbook.steps[r.index]!.type === "drag" ? { points: (playbook.steps[r.index] as { points: unknown[] }).points.length } : {}),
  })).join("\n") + "\n";
}

const OVERLAY_SCRIPT = join("scripts", "fork", "overlay-cursor.ts");

function overlayScriptPath(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const up of [[".."], ["..", ".."]]) {
    const candidate = join(here, ...up, OVERLAY_SCRIPT);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** The fork's overlay script, run to completion; the take is not done until its movie is. */
function renderTouches(dir: string, movie: string, log: (line: string) => void): string | null {
  const script = overlayScriptPath();
  if (!script) {
    log("note: the touch overlay script is not next to this serve-sim; no -with-cursor movie");
    return null;
  }
  log("drawing the touches onto the movie…");
  const overlay = spawnSync("bun", ["run", script, dir], { encoding: "utf8" });
  writeFileSync(join(dir, "overlay.log"), `${overlay.stdout ?? ""}${overlay.stderr ?? ""}${overlay.error ? String(overlay.error) : ""}`);
  const rendered = cursorMovieName(movie);
  if (overlay.status === 0 && existsSync(join(dir, rendered))) return rendered;
  log(`note: the touch overlay failed; see ${join(dir, "overlay.log")}`);
  return null;
}

export interface TakeOptions {
  log(line: string): void;
  /** Plays the steps; `onSent` must see every touch frame as it goes out, `log` every line. */
  play(onSent: (frame: TouchFrame, wallMs: number) => void, log: (line: string) => void): Promise<RunResult>;
  now?: () => Date;
  /** Burns the touches into the movie in `dir`; returns the rendered file's name, or null. */
  overlay?: (dir: string, movie: string, log: (line: string) => void) => string | null;
}

export interface TakeResult {
  ok: boolean;
  dir: string;
  movie?: string;
  touches?: string;
  reason?: string;
}

/** Record a take around `play`, then save everything into its folder. */
export async function recordTake(folder: string, playbook: Playbook, server: PlaybookServer, options: TakeOptions): Promise<TakeResult> {
  const startUrl = recordingUrlForWsUrl(server.wsUrl, "start");
  const stopUrl = recordingUrlForWsUrl(server.wsUrl, "stop");
  const indexUrl = recordingUrlForWsUrl(server.wsUrl, "index");
  if (!startUrl || !stopUrl || !indexUrl) throw new Error(`cannot derive the recording endpoints from ${server.wsUrl}`);

  const date = (options.now ?? (() => new Date()))();
  const name = takeName(date);
  const outDir = join(folder, "out");
  mkdirSync(outDir, { recursive: true });
  let dir = uniqueTakeDir(outDir, name);
  mkdirSync(dir);
  const logLines: string[] = [];
  const log = (line: string) => { logLines.push(line); options.log(line); };

  const start = new URL(startUrl);
  start.searchParams.set("index", "1");
  const started = await fetch(start, { method: "POST" });
  if (!started.ok) {
    const body = await started.text().catch(() => "");
    throw new Error(`could not start recording (HTTP ${started.status}${body ? `: ${body.trim()}` : ""})`);
  }
  const { token } = await started.json() as { token?: string };
  const startWallMs = Date.now();

  const sent: SentTouch[] = [];
  let result: RunResult;
  try {
    await new Promise((resolve) => setTimeout(resolve, LEAD_IN_MS));
    result = await options.play((frame, wallMs) => sent.push({ frame, wallMs }), log);
    await new Promise((resolve) => setTimeout(resolve, LEAD_OUT_MS));
  } catch (error) {
    // Whatever went wrong, the recording is still stopped and kept below.
    result = { ok: false, steps: [], failedStep: -1, reason: error instanceof Error ? error.message : String(error) };
  }

  const stop = new URL(stopUrl);
  if (token) stop.searchParams.set("token", token);
  const stopped = await fetch(stop, { method: "POST" });
  if (!stopped.ok || !stopped.body) throw new Error(`could not stop recording (HTTP ${stopped.status})`);
  const movie = `${name}.mp4`;
  await saveRecordingBody(stopped.body, join(dir, movie), { exclusive: true });

  // The stop's summary header leaves the index out; its clock comes from the
  // index file's header line, which says where pts 0 sits on the wall clock.
  const { summary } = splitRecordingSummary(stopped.headers.get(RECORDING_SUMMARY_HEADER) ?? "");
  let header: IndexHeader | null = null;
  if (token) {
    const url = new URL(indexUrl);
    url.searchParams.set("token", token);
    url.searchParams.set("file", movie);
    const res = await fetch(url).catch(() => null);
    if (res?.ok) {
      const text = await res.text();
      writeFileSync(join(dir, `${name}.index.jsonl`), text);
      header = indexHeader(text);
    } else log(`note: the recording index could not be fetched (HTTP ${res?.status ?? "error"}); the movie is saved`);
  }
  const originWall = header?.clock?.originWall ?? null;
  const originWallMs = originWall ? Date.parse(originWall) : null;
  if (originWallMs === null) log("note: the movie's clock is unknown, so step times and touches cannot be placed exactly");
  const rotation = typeof header?.rotation === "number" ? header.rotation : typeof summary.rotation === "number" ? summary.rotation : 0;

  writeFileSync(join(dir, "steps.jsonl"), stepLines(playbook, result.steps, originWallMs));
  const track: PointerTrack = {
    version: 1,
    startedAt: new Date(startWallMs + DISPLAY_LATENCY_MS).toISOString(),
    video: null,
    pinch: "",
    events: pointerEvents(sent, startWallMs, header?.width && header?.height ? header.height / header.width : undefined),
    device: server.device,
    movie,
    source: "native",
    movieStartedAt: originWall,
    rotation,
    marker: "finger",
  };
  writeFileSync(join(dir, "pointer-track.json"), JSON.stringify(track));

  if (!result.ok) {
    const step = playbook.steps[result.failedStep];
    log(step
      ? `step ${result.failedStep + 1} (${step.type}${step.note ? `, ${step.note}` : ""}) failed: ${result.reason}`
      : `the take failed: ${result.reason}`);
  }

  const touches = (options.overlay ?? renderTouches)(dir, movie, log) ?? undefined;

  const stalls = result.steps.filter((r) => r.lateMs !== undefined);
  if (stalls.length) {
    log(`note: the input stalled in ${stalls.map((r) => `step ${r.index + 1} (${r.lateMs} ms)`).join(", ")}; the gesture paused there, look at the movie and take it again if the pause shows`);
  }

  writeFileSync(join(dir, "play.log"), logLines.join("\n") + "\n");
  if (!result.ok) {
    const failedDir = `${dir}-failed`;
    renameSync(dir, failedDir);
    dir = failedDir;
  }
  return { ok: result.ok, dir, movie, touches, reason: result.ok ? undefined : result.reason };
}
