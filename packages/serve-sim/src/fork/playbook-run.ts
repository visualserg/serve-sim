// fork: plays a checked playbook's steps against one device. Everything the
// steps need from the outside (accessibility snapshots, the input link, the
// app launch, the clock) comes in through RunnerDeps, so the order of things
// is tested without a simulator.
//
// Snapshots cost about half a second, so they are read when the screen may
// have changed (after a launch, tap or button) and, where the playbook
// allows, during its pauses. Strokes do not move the screen, so a run of
// drags shares one snapshot, and every content drag in that run is checked
// against it before the first one touches the screen.

import type { Playbook, PlaybookStep, PlaybookTarget } from "./playbook-format";
import { dragFrames, dragOnScreen, tapFrames, type Rect } from "./playbook-geometry";
import type { HidLink, PlayReport } from "./playbook-sender";
import { describeTarget, elementsAt, findTarget, labelMatches, type Snapshot } from "./playbook-targets";

export interface RunnerDeps {
  snapshot(): Promise<Snapshot>;
  link: HidLink;
  launch(bundleId: string): Promise<void>;
  /** The name under the app's icon on the home screen. */
  appName(bundleId: string): Promise<string>;
  log(line: string): void;
  sleep(ms: number): Promise<void>;
  /** Host clock, ms since epoch. */
  now(): number;
}

export interface StepRecord {
  index: number;
  type: PlaybookStep["type"];
  note?: string;
  startedAt: number;
  endedAt: number;
  error?: string;
  /** Input went out this late at worst (only when it stalled): the movie may jump there. */
  lateMs?: number;
}

/** Input this late is a stall worth a retake. */
export const STALL_MS = 50;

export type RunResult =
  | { ok: true; steps: StepRecord[] }
  | { ok: false; steps: StepRecord[]; failedStep: number; reason: string };

/** How often `wait until` looks again. */
export const UNTIL_POLL_MS = 300;

/** A launch from the home screen looks through this many pages for the icon. */
export const HOME_PAGES = 6;
/** How long a freshly booted home screen may take to be readable. */
export const HOME_READY_MS = 30_000;
/** A page swipe: right to left across the empty middle of the screen. */
const PAGE_SWIPE: Array<[number, number, number]> = [[0.82, 0.62, 0], [0.62, 0.62, 90], [0.38, 0.62, 180], [0.2, 0.62, 260]];
/** Pause after a swipe or the home button, for the page to settle. */
const HOME_SETTLE_MS = 700;

class StepError extends Error {}

export async function runPlaybook(playbook: Playbook, deps: RunnerDeps, signal?: AbortSignal): Promise<RunResult> {
  const steps = playbook.steps;
  const records: StepRecord[] = [];
  let snapshot: Snapshot | null = null;
  let stale = true;
  /**
   * The snapshot was read during a pause, with the screen at rest. One read
   * by a wait for an element may have caught it mid-animation. Drags do not
   * change the screen, so a settled read stays good through a run of them.
   */
  let settled = false;
  /** Steps whose start was already checked against the current screen. */
  let checkedThrough = -1;

  const fresh = async (): Promise<Snapshot> => {
    snapshot = await deps.snapshot();
    stale = false;
    settled = false;
    return snapshot;
  };
  const current = async (): Promise<Snapshot> => (stale || !snapshot ? fresh() : snapshot);

  const frameOf = (snap: Snapshot, target: PlaybookTarget | undefined): Rect => {
    if (!target) return { x: 0, y: 0, w: snap.screen.width, h: snap.screen.height };
    const match = findTarget(snap, target);
    if (!match.ok) throw new StepError(match.reason);
    return match.frame;
  };

  /** Where a content drag starts, in screen points, and the content's own rect. */
  const startOf = (snap: Snapshot, step: Extract<PlaybookStep, { type: "drag" }>) => {
    const frame = frameOf(snap, step.target);
    const [x, y] = dragOnScreen([step.points[0]!], step.space, frame, snap.screen, step.contentSize)[0]!;
    const [cw, ch] = step.contentSize!;
    const scale = Math.min(frame.w / cw, frame.h / ch);
    const content: Rect = { x: frame.x + (frame.w - cw * scale) / 2, y: frame.y + (frame.h - ch * scale) / 2, w: cw * scale, h: ch * scale };
    return { x: x * snap.screen.width, y: y * snap.screen.height, frame, content };
  };

  /**
   * Whether the run of drags starting here has anything to check against the
   * screen: a drag on a target, or in content. A run of plain screen drags
   * (a slider swept by coordinates) needs no read, and a read can take seconds.
   */
  const runNeedsScreen = (from: number): boolean => {
    for (let i = from; i < steps.length; i++) {
      const step = steps[i]!;
      if (step.type === "wait" && "ms" in step) continue;
      if (step.type !== "drag") return false;
      if (step.target !== undefined || step.space !== "screen") return true;
    }
    return false;
  };

  /** A content drag must not start on another element lying over its content. */
  const checkStarts = (snap: Snapshot, from: number) => {
    for (let i = from; i < steps.length; i++) {
      const step = steps[i]!;
      if (step.type === "wait" && "ms" in step) continue;
      if (step.type !== "drag") break;
      checkedThrough = i;
      if (step.space !== "content") continue;
      const { x, y, frame, content } = startOf(snap, step);
      const covering = elementsAt(snap, x, y, frame).filter((n) => {
        // Containers holding the whole content are not in its way.
        const f = n.frame;
        return !(f.x <= content.x && f.y <= content.y && f.x + f.w >= content.x + content.w && f.y + f.h >= content.y + content.h);
      });
      if (covering.length) {
        const what = covering.map((n) => n.label?.replace(/\n/g, " / ") || n.id || n.role).join(", ");
        throw new StepError(
          `step ${i + 1} would start at ${Math.round(x)},${Math.round(y)} pt, on ${what}; a touch there would not draw`,
        );
      }
    }
  };

  const waitUntil = async (target: PlaybookTarget, gone: boolean, timeout: number): Promise<void> => {
    const deadline = deps.now() + timeout;
    let unreadable: string | null = null;
    while (!signal?.aborted) {
      let found: boolean | null;
      try {
        found = findTarget(await fresh(), target).ok;
        unreadable = null;
      } catch (error) {
        // An app still starting has no elements yet; the server reports that as an error.
        found = null;
        unreadable = error instanceof Error ? error.message : String(error);
      }
      if (found !== null && found !== gone) return;
      if (deps.now() >= deadline) {
        const why = unreadable ? ` (the screen could not be read: ${unreadable})` : "";
        throw new StepError(`${describeTarget(target)} ${gone ? "still on screen" : "did not appear"} after ${timeout} ms${why}`);
      }
      await deps.sleep(UNTIL_POLL_MS);
    }
    throw new StepError("stopped");
  };

  let late: PlayReport | null = null;
  const noteLate = (report: PlayReport) => { late = report; };

  /** The home screen as it is now, waiting out a home screen still starting. */
  const homeScreen = async (): Promise<Snapshot> => {
    const deadline = deps.now() + HOME_READY_MS;
    for (;;) {
      try {
        return await fresh();
      } catch (error) {
        if (signal?.aborted) throw new StepError("stopped");
        if (deps.now() >= deadline) {
          throw new StepError(`the home screen could not be read (${error instanceof Error ? error.message : String(error)})`);
        }
        await deps.sleep(UNTIL_POLL_MS);
      }
    }
  };

  /** Home button, then swipe pages until the app's icon shows, and tap it. */
  const launchFromHome = async (bundleId: string): Promise<void> => {
    const name = await deps.appName(bundleId);
    await deps.link.button("home");
    await deps.sleep(HOME_SETTLE_MS);
    for (let page = 1; page <= HOME_PAGES; page++) {
      const snap = await homeScreen();
      const icons = snap.nodes.filter((n) => n.role === "button" && labelMatches(n.label, name));
      if (icons.length) {
        const f = icons[0]!.frame;
        noteLate(await deps.link.play(tapFrames([(f.x + f.w / 2) / snap.screen.width, (f.y + f.h / 2) / snap.screen.height]), signal));
        return;
      }
      if (page < HOME_PAGES) {
        noteLate(await deps.link.play(dragFrames(PAGE_SWIPE), signal));
        await deps.sleep(HOME_SETTLE_MS);
      }
    }
    throw new StepError(`no icon named "${name}" on the first ${HOME_PAGES} home screen pages`);
  };

  const run = async (step: PlaybookStep, index: number) => {
    switch (step.type) {
      case "launch": {
        const bundleId = playbook.prepare!.app!.bundleId;
        if (step.from === "home") await launchFromHome(bundleId);
        else await deps.launch(bundleId);
        stale = true;
        return;
      }
      case "button": {
        await deps.link.button(step.name);
        stale = true;
        return;
      }
      case "wait": {
        if ("ms" in step) {
          // A tap on an element, or the first drag of a run (whose starts are
          // all checked against the screen), needs the screen as it is by the
          // end of the pause, not as an earlier wait first saw it mid-animation.
          const next = steps[index + 1];
          const tapNext = next?.type === "tap" && !("point" in next.target);
          const runNext = next?.type === "drag" && index + 1 > checkedThrough && runNeedsScreen(index + 1);
          // A read can take seconds; one already taken at rest is still good.
          if ((!tapNext && !runNext) || (!stale && settled)) { await deps.sleep(step.ms); return; }
          // Read the screen during the pause, so the next step need not.
          const started = deps.now();
          await Promise.all([deps.sleep(step.ms), fresh()]);
          settled = true;
          const took = deps.now() - started;
          if (took > step.ms + 50) deps.log(`  note: reading the screen took ${took} ms, longer than this ${step.ms} ms wait`);
          return;
        }
        return waitUntil(step.until, !!step.gone, step.timeout);
      }
      case "tap": {
        let point: [number, number];
        if ("point" in step.target) point = step.target.point;
        else {
          const match = findTarget(await current(), step.target);
          if (!match.ok) throw new StepError(match.reason);
          point = match.center;
        }
        noteLate(await deps.link.play(tapFrames(point, step.hold), signal));
        stale = true;
        return;
      }
      case "drag": {
        // The first drag of a run checks the whole run, so it needs the screen as it is.
        const needsScreen = step.target !== undefined || step.space !== "screen" || (index > checkedThrough && runNeedsScreen(index));
        const snap = needsScreen ? await current() : snapshot;
        if (snap && index > checkedThrough) checkStarts(snap, index);
        const frame = snap ? frameOf(snap, step.target) : { x: 0, y: 0, w: 1, h: 1 };
        const screen = snap?.screen ?? { width: 1, height: 1 };
        const points = dragOnScreen(step.points, step.space, frame, screen, step.contentSize);
        noteLate(await deps.link.play(dragFrames(points), signal));
        return;
      }
    }
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const record: StepRecord = { index: i, type: step.type, ...(step.note ? { note: step.note } : {}), startedAt: deps.now(), endedAt: 0 };
    records.push(record);
    try {
      if (signal?.aborted) throw new StepError("stopped");
      late = null;
      await run(step, i);
      record.endedAt = deps.now();
      deps.log(`[${String(i + 1).padStart(String(steps.length).length)}/${steps.length}] ${summary(step)}${step.note ? `  (${step.note})` : ""}`);
      const report = late as PlayReport | null;
      if (report && report.lateMs >= STALL_MS) {
        record.lateMs = report.lateMs;
        deps.log(`  note: the input stalled for ${report.lateMs} ms in this step (the host was busy); the gesture paused there`);
      }
    } catch (error) {
      deps.link.release();
      record.endedAt = deps.now();
      record.error = error instanceof Error ? error.message : String(error);
      return { ok: false, steps: records, failedStep: i, reason: record.error };
    }
  }
  return { ok: true, steps: records };
}

function summary(step: PlaybookStep): string {
  switch (step.type) {
    case "launch": return step.from === "home" ? "launch from the home screen" : "launch";
    case "button": return `button ${step.name}`;
    case "tap": return `tap ${describeTarget(step.target)}`;
    case "wait": return "ms" in step ? `wait ${step.ms} ms` : `wait until ${describeTarget(step.until)}${step.gone ? " is gone" : ""}`;
    case "drag": {
      const duration = step.points[step.points.length - 1]![2];
      return `drag ${step.space}${step.target ? ` on ${describeTarget(step.target)}` : ""}, ${step.points.length} points, ${(duration / 1000).toFixed(2)} s`;
    }
  }
}
