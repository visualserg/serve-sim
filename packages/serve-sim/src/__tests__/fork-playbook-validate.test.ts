import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { folderFiles, validatePlaybook, type PlaybookFiles } from "../fork/playbook-validate";

/** A folder holding these files; images have a size, other files none. */
function files(entries: Record<string, [number, number] | "file">): PlaybookFiles {
  return {
    exists: (path) => path in entries,
    size: (path) => {
      const entry = entries[path];
      return Array.isArray(entry) ? { width: entry[0], height: entry[1] } : null;
    },
  };
}

const folder = files({ "before.jpg": [822, 1247], "after.png": [822, 1247], "notes.txt": "file", "small.png": [10, 10] });

const stroke = (extra: Record<string, unknown> = {}) => ({
  type: "drag",
  space: "content",
  contentSize: [822, 1247],
  points: [[400, 600, 0], [410, 610, 16], [420, 615, 33]],
  ...extra,
});

/** A complete, valid playbook; tests break one thing at a time. */
function playbook(): Record<string, any> {
  return {
    version: 1,
    device: "reel-base",
    expect: { language: "en", screen: [402, 874] },
    sameSize: ["before.jpg", "after.png"],
    prepare: {
      statusBar: "9:41",
      appearance: "light",
      photos: ["before.jpg"],
      app: {
        bundleId: "com.example.app",
        permissions: ["photos"],
        files: { result: "after.png" },
        overrides: { mockResult: "${files.result}", useMock: "true" },
        prefs: { LOCALE: "en", seen: true, count: 3 },
      },
    },
    steps: [
      { type: "launch" },
      { type: "wait", until: { id: "pick-photo" }, timeout: 10000 },
      { type: "tap", target: { id: "pick-photo" } },
      { type: "wait", ms: 800, note: "the grid settles" },
      { type: "tap", target: { role: "image", nth: 1 }, hold: 80 },
      { type: "drag", space: "screen", points: [[0.36, 0.85, 0], [0.39, 0.85, 300]] },
      { type: "drag", target: { role: "slider" }, space: "element", points: [[0.5, 0.5, 0], [0.9, 0.5, 200]] },
      stroke(),
      { type: "tap", target: { label: "next" } },
      { type: "wait", until: { label: "Processing" }, gone: true, timeout: 30000 },
      { type: "tap", target: { point: [0.5, 0.5] } },
      { type: "button", name: "home" },
    ],
  };
}

function errorsOf(raw: unknown, f: PlaybookFiles = folder): string[] {
  const result = validatePlaybook(raw, f);
  return result.ok ? [] : result.errors;
}

describe("validatePlaybook", () => {
  test("a complete playbook passes and comes back typed", () => {
    const result = validatePlaybook(playbook(), folder);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.playbook.steps).toHaveLength(12);
  });

  test("the smallest playbook is a version and one step", () => {
    expect(errorsOf({ version: 1, steps: [{ type: "wait", ms: 10 }] })).toEqual([]);
  });

  test("the version must be one this player knows", () => {
    expect(errorsOf({ ...playbook(), version: 2 })).toEqual(["version: 2 is not supported (this serve-sim plays version 1)"]);
    expect(errorsOf({ ...playbook(), version: undefined })).toEqual(["version: required"]);
  });

  test("unknown keys are errors at every level, with their path", () => {
    const p = playbook();
    p.extra = 1;
    p.prepare.app.icon = "x";
    p.steps[2].force = true;
    p.steps[2].target.within = "x";
    expect(errorsOf(p)).toEqual([
      "extra: unknown key",
      "prepare.app.icon: unknown key",
      "steps[2].force: unknown key",
      "steps[2].target.within: unknown key",
    ]);
  });

  test("not an object, or no steps", () => {
    expect(errorsOf([])).toEqual(["playbook: must be an object"]);
    expect(errorsOf({ version: 1, steps: [] })).toEqual(["steps: must have at least one step"]);
  });

  test("unknown step types are errors", () => {
    const p = playbook();
    p.steps[0] = { type: "pinch" };
    expect(errorsOf(p)).toEqual(['steps[0].type: unknown step "pinch"']);
  });

  test("a target is exactly one of id, label, role or point", () => {
    const p = playbook();
    p.steps[2].target = { id: "a", label: "b" };
    p.steps[4].target = { role: "image", nth: -1 };
    p.steps[10].target = { point: [1.5, 0.5] };
    p.steps[8].target = {};
    expect(errorsOf(p)).toEqual([
      "steps[2].target: give one of id, label, role or point",
      "steps[4].target.nth: must be a whole number, 0 or more",
      "steps[8].target: give one of id, label, role or point",
      "steps[10].target.point: must be [x, y] with each between 0 and 1",
    ]);
  });

  test("drag points are [x, y, t] with t rising from 0", () => {
    const p = playbook();
    p.steps[7] = stroke({ points: [[400, 600, 5], [410, 610, 16]] });
    expect(errorsOf(p)).toEqual(["steps[7].points[0]: t must start at 0"]);
    p.steps[7] = stroke({ points: [[400, 600, 0], [410, 610, 16], [420, 615, 16]] });
    expect(errorsOf(p)).toEqual(["steps[7].points[2]: t must rise (16 after 16)"]);
    p.steps[7] = stroke({ points: [[400, 600, 0]] });
    expect(errorsOf(p)).toEqual(["steps[7].points: a drag needs at least two points"]);
    p.steps[7] = stroke({ points: [[400, 600, 0], [410, 610]] });
    expect(errorsOf(p)).toEqual(["steps[7].points[1]: must be [x, y, t]"]);
  });

  test("points stay inside their space", () => {
    const p = playbook();
    p.steps[5].points = [[0.36, 0.85, 0], [1.2, 0.85, 300]];
    p.steps[7] = stroke({ points: [[400, 600, 0], [823, 610, 16]] });
    expect(errorsOf(p)).toEqual([
      "steps[5].points[1]: outside the screen (0..1)",
      "steps[7].points[1]: outside the content (822×1247)",
    ]);
  });

  test("content drags need a size, fit only contain; screen drags take no target", () => {
    const p = playbook();
    p.steps[7] = stroke({ contentSize: undefined });
    p.steps[5].target = { id: "x" };
    p.steps[6].contentSize = [10, 10];
    expect(errorsOf(p)).toEqual([
      "steps[5].target: a screen drag takes no target",
      "steps[6].contentSize: only content drags take one",
      "steps[7].contentSize: required for a content drag",
    ]);
    p.steps[5].target = undefined;
    p.steps[6].contentSize = undefined;
    p.steps[7] = stroke({ fit: "cover" });
    expect(errorsOf(p)).toEqual(['steps[7].fit: only "contain" is supported']);
  });

  test("a drag's target cannot be a point: there is no frame to fit into", () => {
    const p = playbook();
    p.steps[6].target = { point: [0.5, 0.5] };
    expect(errorsOf(p)).toEqual(["steps[6].target: a point has no frame; drag on an element, or give no target for the screen"]);
  });

  test("a wait is either ms or until with a timeout", () => {
    const p = playbook();
    p.steps[3] = { type: "wait", ms: 10, until: { id: "x" }, timeout: 5 };
    p.steps[1] = { type: "wait", until: { id: "x" } };
    expect(errorsOf(p)).toEqual([
      "steps[1].timeout: required with until",
      "steps[3]: a wait takes either ms or until, not both",
    ]);
  });

  test("numbers that are durations are not negative", () => {
    const p = playbook();
    p.steps[3].ms = -1;
    p.steps[4].hold = "long";
    expect(errorsOf(p)).toEqual([
      "steps[3].ms: must be a number, 0 or more",
      "steps[4].hold: must be a number, 0 or more",
    ]);
  });

  test("buttons come from a known list", () => {
    const p = playbook();
    p.steps[11].name = "crown";
    expect(errorsOf(p)).toEqual(['steps[11].name: unknown button "crown" (home, lock, swipe_home)']);
  });

  test("launch may start from the home screen, and from nowhere else", () => {
    const p = playbook();
    p.steps[0] = { type: "launch", from: "home" };
    expect(errorsOf(p)).toEqual([]);
    p.steps[0] = { type: "launch", from: "dock" };
    expect(errorsOf(p)).toEqual(['steps[0].from: only "home" (or leave it out)']);
  });

  test("launch needs the app to launch", () => {
    const p = playbook();
    delete p.prepare.app;
    expect(errorsOf(p)).toEqual(["steps[0]: launch needs prepare.app.bundleId"]);
  });

  test("files are relative paths inside the folder that exist", () => {
    const p = playbook();
    p.prepare.photos = ["/Users/me/before.jpg", "../before.jpg", "missing.jpg", "sub/../before.jpg"];
    expect(errorsOf(p)).toEqual([
      "prepare.photos[0]: must be a path inside the playbook's folder",
      "prepare.photos[1]: must be a path inside the playbook's folder",
      "prepare.photos[2]: no such file in the playbook's folder",
    ]);
  });

  test("images in sameSize share one size, and content drags use it", () => {
    const p = playbook();
    p.sameSize = ["before.jpg", "small.png", "notes.txt"];
    p.steps[7] = stroke({ contentSize: [800, 1247], points: [[400, 600, 0], [410, 610, 16]] });
    expect(errorsOf(p)).toEqual([
      "sameSize[1]: small.png is 10×10, before.jpg is 822×1247",
      "sameSize[2]: notes.txt is not a PNG or JPEG",
      "steps[7].contentSize: 800×1247 differs from the sameSize images (822×1247)",
    ]);
  });

  test("overrides may only name files the app gets", () => {
    const p = playbook();
    p.prepare.app.overrides.other = "${files.nope}";
    p.prepare.app.overrides.count = 3;
    expect(errorsOf(p)).toEqual([
      'prepare.app.overrides.other: ${files.nope} names no file in prepare.app.files',
      "prepare.app.overrides.count: must be a string",
    ]);
  });

  test("expect and prepare values are checked for type", () => {
    const p = playbook();
    p.expect.screen = [402];
    p.prepare.appearance = "sepia";
    p.prepare.app.prefs.list = [1];
    expect(errorsOf(p)).toEqual([
      "expect.screen: must be [width, height] in points",
      'prepare.appearance: must be "light" or "dark"',
      "prepare.app.prefs.list: must be a string, number or boolean",
    ]);
  });

  test("every error is reported, not only the first", () => {
    const p = playbook();
    p.steps[0] = { type: "pinch" };
    p.steps[3].ms = -1;
    expect(errorsOf(p)).toHaveLength(2);
  });
});

describe("folderFiles", () => {
  test("answers for real files, and never for paths outside the folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "playbook-files-"));
    try {
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "a.txt"), "x");
      const f = folderFiles(dir);
      expect(f.exists("sub/a.txt")).toBe(true);
      expect(f.exists("sub")).toBe(false);
      expect(f.exists("missing")).toBe(false);
      expect(f.size("sub/a.txt")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
