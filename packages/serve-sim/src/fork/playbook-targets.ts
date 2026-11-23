// fork: finding a playbook target in an accessibility snapshot. A target that
// matches nothing, or more than one element, is an error that names what is
// on screen instead: the player never taps a guess.

import type { PlaybookTarget } from "./playbook-format";
import type { Rect } from "./playbook-geometry";

/** The part of `/ax/snapshot` the player reads. */
export interface SnapshotNode {
  role: string;
  label?: string;
  id?: string;
  frame: Rect;
}

export interface Snapshot {
  screen: { width: number; height: number };
  nodes: SnapshotNode[];
}

export type TargetMatch =
  | { ok: true; frame: Rect; center: [number, number] }
  | { ok: false; reason: string };

/** Flutter joins merged labels with newlines; a label matches any one line. */
export function labelMatches(label: string | undefined, wanted: string): boolean {
  if (label === undefined) return false;
  return label === wanted || label.split("\n").some((line) => line.trim() === wanted);
}

export function describeTarget(target: PlaybookTarget): string {
  if ("id" in target) return `id "${target.id}"`;
  if ("label" in target) return `label "${target.label}"`;
  if ("role" in target) return `role ${target.role} #${target.nth ?? 0}`;
  return `point ${target.point[0]}, ${target.point[1]}`;
}

/** What is on screen, briefly, for an error message. */
function onScreen(nodes: SnapshotNode[], key: "id" | "label"): string {
  const seen = [...new Set(nodes.map((n) => n[key]).filter((v): v is string => !!v).map((v) => v.replace(/\n/g, " / ")))];
  if (seen.length === 0) return `no element on screen has a ${key}`;
  const shown = seen.slice(0, 12).map((v) => JSON.stringify(v)).join(", ");
  return `on screen: ${shown}${seen.length > 12 ? `, and ${seen.length - 12} more` : ""}`;
}

export function findTarget(snapshot: Snapshot, target: PlaybookTarget): TargetMatch {
  const { width, height } = snapshot.screen;
  if ("point" in target) {
    const [x, y] = target.point;
    return { ok: true, frame: { x: x * width, y: y * height, w: 0, h: 0 }, center: [x, y] };
  }
  let matches: SnapshotNode[];
  if ("id" in target) {
    matches = snapshot.nodes.filter((n) => n.id === target.id);
    if (matches.length === 0) return { ok: false, reason: `no element with ${describeTarget(target)} (${onScreen(snapshot.nodes, "id")})` };
  } else if ("label" in target) {
    matches = snapshot.nodes.filter((n) => labelMatches(n.label, target.label));
    if (matches.length === 0) return { ok: false, reason: `no element with ${describeTarget(target)} (${onScreen(snapshot.nodes, "label")})` };
  } else {
    const all = inReadingOrder(snapshot.nodes.filter((n) => n.role === target.role));
    const nth = target.nth ?? 0;
    if (nth >= all.length) {
      return { ok: false, reason: `no ${describeTarget(target)}: ${all.length} element${all.length === 1 ? "" : "s"} with role ${target.role} on screen` };
    }
    matches = [all[nth]!];
  }
  if (matches.length > 1) {
    const frames = matches.map((m) => `${m.frame.x},${m.frame.y}`).join("; ");
    return { ok: false, reason: `${matches.length} elements with ${describeTarget(target)} (at ${frames}); make the target unique` };
  }
  const frame = matches[0]!.frame;
  return { ok: true, frame, center: [(frame.x + frame.w / 2) / width, (frame.y + frame.h / 2) / height] };
}

/** Rows closer than this (points) count as one row. */
const ROW_TOLERANCE = 4;

/**
 * Top to bottom, then left to right. The accessibility tree's own order is
 * not the screen's: the system photo picker listed a grid's third column
 * first, so `nth` counts as a reader would.
 */
export function inReadingOrder<T extends { frame: Rect }>(nodes: T[]): T[] {
  return [...nodes].sort((a, b) => {
    const dy = a.frame.y - b.frame.y;
    return Math.abs(dy) > ROW_TOLERANCE ? dy : a.frame.x - b.frame.x;
  });
}

/** Elements whose frame holds this screen point (in points), the target itself excluded. */
export function elementsAt(snapshot: Snapshot, x: number, y: number, except?: Rect): SnapshotNode[] {
  return snapshot.nodes.filter((n) => {
    const f = n.frame;
    if (except && f.x === except.x && f.y === except.y && f.w === except.w && f.h === except.h) return false;
    return x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h;
  });
}
