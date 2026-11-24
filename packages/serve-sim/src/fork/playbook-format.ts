// fork: the playbook, a scenario file that `serve-sim play` runs on the
// simulator while recording it. One folder holds the playbook and every file
// it names, so the folder alone reproduces the take.
//
// Version 1. The format is strict: an unknown key, step type or version is an
// error before anything runs, so a newer file never half-works on an older
// player.

export const PLAYBOOK_VERSION = 1;
export const PLAYBOOK_FILE = "playbook.json";

/** Hardware buttons a `button` step may press. */
export const PLAYBOOK_BUTTONS = ["home", "lock", "swipe_home"] as const;
export type PlaybookButton = (typeof PLAYBOOK_BUTTONS)[number];

/**
 * What a step acts on. With no target, a step acts on the whole screen.
 * - `id`: the element's accessibility identifier (AXUniqueId).
 * - `label`: its label, or one line of it (Flutter joins merged labels with
 *   newlines, as in `compare\nCompare`).
 * - `role` and `nth`: the nth element with that role on screen, counted in
 *   reading order (top to bottom, then left to right; the tree's own order is
 *   not the screen's), for elements that carry no identifier (a slider, cells
 *   of a system grid).
 * - `point`: a point on screen, 0..1 from the top-left corner.
 */
export type PlaybookTarget =
  | { id: string }
  | { label: string }
  | { role: string; nth?: number }
  | { point: [number, number] };

/** A point of a drag: x, y in the drag's space, and ms from the drag's start. */
export type DragPoint = [number, number, number];

/**
 * - `screen`: fractions of the screen, 0..1.
 * - `element`: fractions of the target's frame, 0..1.
 * - `content`: pixels of content `contentSize` big, fitted into the target's
 *   frame by `fit` (centered `contain`, the only fit so far). This is how a
 *   stroke drawn on a photo is given without knowing the device.
 */
export type DragSpace = "screen" | "element" | "content";

export type PlaybookStep =
  /**
   * Start the app. Plain: by `simctl launch`, the app simply appears. With
   * `from: "home"`: as a person would, from the home screen, swiping pages
   * until its icon shows and tapping it, so the take shows how it opened.
   */
  | { type: "launch"; from?: "home"; note?: string }
  | { type: "tap"; target: PlaybookTarget; hold?: number; note?: string }
  | {
    type: "drag";
    target?: PlaybookTarget;
    space: DragSpace;
    contentSize?: [number, number];
    fit?: "contain";
    points: DragPoint[];
    note?: string;
  }
  | { type: "wait"; ms: number; note?: string }
  | { type: "wait"; until: PlaybookTarget; gone?: boolean; timeout: number; note?: string }
  | { type: "button"; name: PlaybookButton; note?: string };

export interface PlaybookApp {
  bundleId: string;
  /** `simctl privacy` services to grant, e.g. "photos". */
  permissions?: string[];
  /** Name → file in the folder; copied into the app's data container. */
  files?: Record<string, string>;
  /** Debug overrides; `${files.<name>}` becomes that file's path in the container. */
  overrides?: Record<string, string>;
  /** shared_preferences keys, as `just prefs` writes them. */
  prefs?: Record<string, string | number | boolean>;
}

export interface PlaybookPrepare {
  statusBar?: string;
  appearance?: "light" | "dark";
  /** Added to the photo library in this order. */
  photos?: string[];
  app?: PlaybookApp;
}

export interface Playbook {
  version: typeof PLAYBOOK_VERSION;
  /** The reference simulator a take is cloned from. */
  device?: string;
  /** Checked against the take's device, not set on it. */
  expect?: { language?: string; screen?: [number, number] };
  /**
   * Images that must share one pixel size. Every `content` drag's
   * `contentSize` must equal it too.
   */
  sameSize?: string[];
  prepare?: PlaybookPrepare;
  steps: PlaybookStep[];
}
