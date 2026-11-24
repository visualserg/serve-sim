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

/** A touch shorter than this stays drawn this long from its start: a 40 ms tap is otherwise two frames. */
export const TOUCH_MIN_SHOW_MS = 250;
/** The finger stays drawn this long after it lifts, as a fingertip leaves the glass. */
export const TOUCH_LINGER_MS = 80;

/**
 * The touches as a pointer track. A finger is drawn only around a touch:
 * every touch frame is a move over the screen, and a while after the lift
 * (long enough that a tap can be seen, see TOUCH_MIN_SHOW_MS) it moves off,
 * unless the next touch has begun by then. No press state is recorded: the
 * finger marker is drawn the same throughout.
 */
export function touchEvents(sent: SentTouch[], startWallMs: number): PointerSample[] {
  const events: PointerSample[] = [{ t: 0, e: "move", x: 0.5, y: 0.5, over: false, alt: false }];
  let touchStart = 0;
  let off: PointerSample | null = null;
  for (const { frame, wallMs } of sent) {
    const t = Math.max(0, wallMs - startWallMs);
    if (frame.type === "begin") {
      // The previous finger leaves when this one lands, if it was still shown.
      if (off) events.push({ ...off, t: Math.min(off.t, t) });
      off = null;
      touchStart = t;
    }
    events.push({ t, e: "move", x: frame.x, y: frame.y, over: true, alt: false });
    if (frame.type === "end") {
      off = { t: Math.max(t + TOUCH_LINGER_MS, touchStart + TOUCH_MIN_SHOW_MS), e: "move", x: frame.x, y: frame.y, over: false, alt: false };
    }
  }
  if (off) events.push(off);
  return events;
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
    events: touchEvents(sent, startWallMs),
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
