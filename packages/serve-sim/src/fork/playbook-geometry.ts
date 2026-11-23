// fork: where a playbook point lands on screen, and the touch frames a step
// turns into. Pure functions: no device, no clock.

import type { DragPoint, DragSpace } from "./playbook-format";

/** A frame in screen points, as the accessibility snapshot reports it. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ScreenSize {
  width: number;
  height: number;
}

/** A point as fractions of the screen, 0..1 from the top-left. */
export type ScreenPoint = [number, number];

/**
 * Map one point of a drag to screen fractions. `frame` is the target's frame
 * (the whole screen when the step names no target).
 */
export function toScreen(
  point: [number, number],
  space: DragSpace,
  frame: Rect,
  screen: ScreenSize,
  contentSize?: [number, number],
): ScreenPoint {
  const [x, y] = point;
  if (space === "screen") return [x, y];
  if (space === "element") {
    return [(frame.x + x * frame.w) / screen.width, (frame.y + y * frame.h) / screen.height];
  }
  const [cw, ch] = contentSize!;
  const scale = Math.min(frame.w / cw, frame.h / ch);
  const left = frame.x + (frame.w - cw * scale) / 2;
  const top = frame.y + (frame.h - ch * scale) / 2;
  return [(left + x * scale) / screen.width, (top + y * scale) / screen.height];
}

export type TouchPhase = "begin" | "move" | "end";

/** One touch frame, `at` ms after the step starts. */
export interface TouchFrame {
  at: number;
  type: TouchPhase;
  x: number;
  y: number;
}

/** Rate moves are sent at while a finger is down. */
export const TOUCH_HZ = 60;

/**
 * A drag as touch frames: down at the first point, a move on every tick of a
 * `hz` grid with the position interpolated by time between the given points,
 * then a move to the last point and the lift there. Points come with their own
 * time, so the speed is the author's, not the player's.
 */
export function dragFrames(points: Array<[number, number, number]>, hz = TOUCH_HZ): TouchFrame[] {
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const end = last[2];
  const frames: TouchFrame[] = [{ at: 0, type: "begin", x: first[0], y: first[1] }];
  const tick = 1000 / hz;
  let segment = 0;
  for (let k = 1; k * tick < end; k++) {
    const at = k * tick;
    while (points[segment + 1]![2] <= at) segment++;
    const a = points[segment]!;
    const b = points[segment + 1]!;
    const f = (at - a[2]) / (b[2] - a[2]);
    frames.push({ at, type: "move", x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f });
  }
  frames.push({ at: end, type: "move", x: last[0], y: last[1] });
  frames.push({ at: end, type: "end", x: last[0], y: last[1] });
  return frames;
}

/** Default press length of a tap, as `serve-sim tap` sends it. */
export const TAP_HOLD_MS = 40;

export function tapFrames(point: ScreenPoint, hold = TAP_HOLD_MS): TouchFrame[] {
  return [
    { at: 0, type: "begin", x: point[0], y: point[1] },
    { at: hold, type: "end", x: point[0], y: point[1] },
  ];
}

/** A drag's points mapped to the screen, times kept. */
export function dragOnScreen(
  points: DragPoint[],
  space: DragSpace,
  frame: Rect,
  screen: ScreenSize,
  contentSize?: [number, number],
): Array<[number, number, number]> {
  return points.map(([x, y, t]) => [...toScreen([x, y], space, frame, screen, contentSize), t]);
}

export function contains(rect: Rect, x: number, y: number): boolean {
  return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
}
