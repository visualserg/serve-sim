// fork: the strict check `serve-sim play` runs before anything touches the
// simulator. Every problem is reported with its path (`steps[12].points[3]`),
// all of them at once, so a broken file is fixed in one pass rather than one
// error per run.

import { closeSync, openSync, readSync, statSync } from "fs";
import { isAbsolute, join, posix } from "path";
import { imageSize, type PixelSize } from "./image-size";
import { PLAYBOOK_BUTTONS, PLAYBOOK_VERSION, type Playbook } from "./playbook-format";

/** The playbook's folder, as the check sees it. Paths are relative to it. */
export interface PlaybookFiles {
  exists(path: string): boolean;
  /** Pixel size of a PNG or JPEG, null for anything else. */
  size(path: string): PixelSize | null;
}

export type PlaybookValidation =
  | { ok: true; playbook: Playbook }
  | { ok: false; errors: string[] };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const has = (o: Obj, key: string) => o[key] !== undefined;
const fmt = (s: PixelSize) => `${s.width}×${s.height}`;

const TARGET_KINDS = ["id", "label", "role", "point"] as const;
const STEP_KEYS: Record<string, readonly string[]> = {
  launch: ["type", "from", "note"],
  tap: ["type", "target", "hold", "note"],
  drag: ["type", "target", "space", "contentSize", "fit", "points", "note"],
  wait: ["type", "ms", "until", "gone", "timeout", "note"],
  button: ["type", "name", "note"],
};

export function validatePlaybook(raw: unknown, files: PlaybookFiles): PlaybookValidation {
  const errors: string[] = [];
  const err = (path: string, message: string) => errors.push(`${path}: ${message}`);

  if (!isObj(raw)) return { ok: false, errors: ["playbook: must be an object"] };

  const unknownKeys = (o: Obj, allowed: readonly string[], path: string) => {
    for (const key of Object.keys(o)) {
      if (o[key] !== undefined && !allowed.includes(key)) err(path ? `${path}.${key}` : key, "unknown key");
    }
  };

  const filePath = (value: unknown, path: string): boolean => {
    if (!isText(value)) { err(path, "must be a file name"); return false; }
    const normalized = posix.normalize(value);
    if (isAbsolute(value) || normalized === ".." || normalized.startsWith("../")) {
      err(path, "must be a path inside the playbook's folder");
      return false;
    }
    if (!files.exists(normalized)) { err(path, "no such file in the playbook's folder"); return false; }
    return true;
  };

  const duration = (o: Obj, key: string, path: string) => {
    if (has(o, key) && !(isNum(o[key]) && (o[key] as number) >= 0)) err(`${path}.${key}`, "must be a number, 0 or more");
  };

  const target = (value: unknown, path: string): Obj | null => {
    if (!isObj(value)) { err(path, "give one of id, label, role or point"); return null; }
    unknownKeys(value, ["id", "label", "role", "nth", "point"], path);
    const kinds = TARGET_KINDS.filter((k) => has(value, k));
    if (kinds.length !== 1) { err(path, "give one of id, label, role or point"); return null; }
    const kind = kinds[0]!;
    if (kind === "point") {
      const p = value.point;
      if (!(Array.isArray(p) && p.length === 2 && p.every((n) => isNum(n) && n >= 0 && n <= 1))) {
        err(`${path}.point`, "must be [x, y] with each between 0 and 1");
      }
    } else if (!isText(value[kind])) {
      err(`${path}.${kind}`, "must be a non-empty string");
    }
    if (has(value, "nth")) {
      if (kind !== "role") err(`${path}.nth`, "only with role");
      else if (!(Number.isInteger(value.nth) && (value.nth as number) >= 0)) err(`${path}.nth`, "must be a whole number, 0 or more");
    }
    return value;
  };

  unknownKeys(raw, ["version", "device", "expect", "sameSize", "prepare", "steps"], "");

  if (!has(raw, "version")) err("version", "required");
  else if (raw.version !== PLAYBOOK_VERSION) err("version", `${JSON.stringify(raw.version)} is not supported (this serve-sim plays version ${PLAYBOOK_VERSION})`);

  if (has(raw, "device") && !isText(raw.device)) err("device", "must be a simulator name");

  if (has(raw, "expect")) {
    const e = raw.expect;
    if (!isObj(e)) err("expect", "must be an object");
    else {
      unknownKeys(e, ["language", "screen"], "expect");
      if (has(e, "language") && !isText(e.language)) err("expect.language", "must be a language code");
      if (has(e, "screen")) {
        const s = e.screen;
        if (!(Array.isArray(s) && s.length === 2 && s.every((n) => isNum(n) && n > 0))) err("expect.screen", "must be [width, height] in points");
      }
    }
  }

  let shared: PixelSize | null = null;
  if (has(raw, "sameSize")) {
    const list = raw.sameSize;
    if (!Array.isArray(list)) err("sameSize", "must be a list of image files");
    else {
      let first: string | null = null;
      list.forEach((value, i) => {
        const path = `sameSize[${i}]`;
        if (!filePath(value, path)) return;
        const name = posix.normalize(value as string);
        const size = files.size(name);
        if (!size) { err(path, `${name} is not a PNG or JPEG`); return; }
        if (!shared) { shared = size; first = name; return; }
        if (size.width !== shared.width || size.height !== shared.height) err(path, `${name} is ${fmt(size)}, ${first} is ${fmt(shared)}`);
      });
    }
  }

  let bundleId: string | null = null;
  if (has(raw, "prepare")) {
    const p = raw.prepare;
    if (!isObj(p)) err("prepare", "must be an object");
    else {
      unknownKeys(p, ["statusBar", "appearance", "photos", "app"], "prepare");
      if (has(p, "statusBar") && !isText(p.statusBar)) err("prepare.statusBar", "must be a time, e.g. 9:41");
      if (has(p, "appearance") && p.appearance !== "light" && p.appearance !== "dark") err("prepare.appearance", 'must be "light" or "dark"');
      if (has(p, "photos")) {
        if (!Array.isArray(p.photos)) err("prepare.photos", "must be a list of files");
        else p.photos.forEach((v, i) => filePath(v, `prepare.photos[${i}]`));
      }
      if (has(p, "app")) {
        const a = p.app;
        if (!isObj(a)) err("prepare.app", "must be an object");
        else {
          unknownKeys(a, ["bundleId", "permissions", "files", "overrides", "prefs"], "prepare.app");
          if (!isText(a.bundleId)) err("prepare.app.bundleId", "required");
          else bundleId = a.bundleId;
          if (has(a, "permissions") && !(Array.isArray(a.permissions) && a.permissions.every(isText))) {
            err("prepare.app.permissions", "must be a list of services, e.g. photos");
          }
          const fileNames = new Set<string>();
          if (has(a, "files")) {
            if (!isObj(a.files)) err("prepare.app.files", "must map names to files");
            else for (const [name, value] of Object.entries(a.files)) {
              if (!/^[A-Za-z0-9_.-]+$/.test(name)) err(`prepare.app.files.${name}`, "names use letters, digits, _ . -");
              if (filePath(value, `prepare.app.files.${name}`)) fileNames.add(name);
            }
          }
          if (has(a, "overrides")) {
            if (!isObj(a.overrides)) err("prepare.app.overrides", "must map keys to values");
            else for (const [key, value] of Object.entries(a.overrides)) {
              const path = `prepare.app.overrides.${key}`;
              if (typeof value !== "string") { err(path, "must be a string"); continue; }
              for (const m of value.matchAll(/\$\{files\.([^}]*)\}/g)) {
                const known = isObj(a.files) && Object.prototype.hasOwnProperty.call(a.files, m[1]!);
                if (!known) err(path, `\${files.${m[1]}} names no file in prepare.app.files`);
              }
            }
          }
          if (has(a, "prefs")) {
            if (!isObj(a.prefs)) err("prepare.app.prefs", "must map keys to values");
            else for (const [key, value] of Object.entries(a.prefs)) {
              if (!["string", "number", "boolean"].includes(typeof value)) err(`prepare.app.prefs.${key}`, "must be a string, number or boolean");
            }
          }
        }
      }
    }
  }

  if (!Array.isArray(raw.steps)) err("steps", "required, a list of steps");
  else if (raw.steps.length === 0) err("steps", "must have at least one step");
  else raw.steps.forEach((step, i) => {
    const path = `steps[${i}]`;
    if (!isObj(step)) { err(path, "must be an object"); return; }
    const allowed = typeof step.type === "string" ? STEP_KEYS[step.type] : undefined;
    if (!allowed) { err(`${path}.type`, `unknown step ${JSON.stringify(step.type)}`); return; }
    unknownKeys(step, allowed, path);
    if (has(step, "note") && typeof step.note !== "string") err(`${path}.note`, "must be text");

    switch (step.type) {
      case "launch":
        if (!bundleId) err(path, "launch needs prepare.app.bundleId");
        if (has(step, "from") && step.from !== "home") err(`${path}.from`, 'only "home" (or leave it out)');
        break;
      case "tap":
        target(step.target, `${path}.target`);
        duration(step, "hold", path);
        break;
      case "wait":
        if (has(step, "ms") && has(step, "until")) { err(path, "a wait takes either ms or until, not both"); break; }
        if (has(step, "ms")) { duration(step, "ms", path); break; }
        if (!has(step, "until")) { err(path, "give ms, or until with a timeout"); break; }
        target(step.until, `${path}.until`);
        if (has(step, "gone") && typeof step.gone !== "boolean") err(`${path}.gone`, "must be true or false");
        if (!has(step, "timeout")) err(`${path}.timeout`, "required with until");
        else duration(step, "timeout", path);
        break;
      case "button":
        if (!PLAYBOOK_BUTTONS.includes(step.name as never)) {
          err(`${path}.name`, `unknown button ${JSON.stringify(step.name)} (${PLAYBOOK_BUTTONS.join(", ")})`);
        }
        break;
      case "drag":
        drag(step, path);
        break;
    }
  });

  function drag(step: Obj, path: string) {
    const space = step.space;
    if (space !== "screen" && space !== "element" && space !== "content") {
      err(`${path}.space`, 'must be "screen", "element" or "content"');
      return;
    }
    if (has(step, "target")) {
      if (space === "screen") err(`${path}.target`, "a screen drag takes no target");
      else {
        const t = target(step.target, `${path}.target`);
        if (t && has(t, "point")) err(`${path}.target`, "a point has no frame; drag on an element, or give no target for the screen");
      }
    }
    let bounds: PixelSize | null = space === "content" ? null : { width: 1, height: 1 };
    if (space === "content") {
      const c = step.contentSize;
      if (!has(step, "contentSize")) err(`${path}.contentSize`, "required for a content drag");
      else if (!(Array.isArray(c) && c.length === 2 && c.every((n) => isNum(n) && n > 0))) err(`${path}.contentSize`, "must be [width, height] in pixels");
      else {
        bounds = { width: c[0] as number, height: c[1] as number };
        if (shared && (bounds.width !== (shared as PixelSize).width || bounds.height !== (shared as PixelSize).height)) {
          err(`${path}.contentSize`, `${fmt(bounds)} differs from the sameSize images (${fmt(shared)})`);
        }
      }
      if (has(step, "fit") && step.fit !== "contain") err(`${path}.fit`, 'only "contain" is supported');
    } else {
      if (has(step, "contentSize")) err(`${path}.contentSize`, "only content drags take one");
      if (has(step, "fit")) err(`${path}.fit`, "only content drags take one");
    }

    const points = step.points;
    if (!Array.isArray(points)) { err(`${path}.points`, "must be a list of [x, y, t]"); return; }
    if (points.length < 2) { err(`${path}.points`, "a drag needs at least two points"); return; }
    let lastT: number | null = null;
    for (let j = 0; j < points.length; j++) {
      const p = points[j];
      const pp = `${path}.points[${j}]`;
      if (!(Array.isArray(p) && p.length === 3 && p.every(isNum))) { err(pp, "must be [x, y, t]"); return; }
      const [x, y, t] = p as [number, number, number];
      if (j === 0 && t !== 0) { err(pp, "t must start at 0"); return; }
      if (lastT !== null && t <= lastT) { err(pp, `t must rise (${t} after ${lastT})`); return; }
      lastT = t;
      if (bounds && (x < 0 || y < 0 || x > bounds.width || y > bounds.height)) {
        err(pp, space === "content" ? `outside the content (${fmt(bounds)})` : `outside the ${space === "screen" ? "screen" : "element"} (0..1)`);
        return;
      }
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, playbook: raw as unknown as Playbook };
}

/** Enough of a file to find a JPEG's frame header past a large EXIF block. */
const HEADER_BYTES = 512 * 1024;

/** The real folder. A path that leaves the folder never exists. */
export function folderFiles(folder: string): PlaybookFiles {
  const inside = (path: string) => {
    const normalized = posix.normalize(path);
    return !isAbsolute(path) && normalized !== ".." && !normalized.startsWith("../") ? join(folder, normalized) : null;
  };
  return {
    exists(path) {
      const full = inside(path);
      try { return full !== null && statSync(full).isFile(); } catch { return false; }
    },
    size(path) {
      const full = inside(path);
      if (!full) return null;
      let fd: number | null = null;
      try {
        fd = openSync(full, "r");
        const buffer = new Uint8Array(HEADER_BYTES);
        const read = readSync(fd, buffer, 0, HEADER_BYTES, 0);
        return imageSize(buffer.subarray(0, read));
      } catch {
        return null;
      } finally {
        if (fd !== null) closeSync(fd);
      }
    },
  };
}
