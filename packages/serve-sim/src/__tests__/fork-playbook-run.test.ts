import { describe, expect, test } from "bun:test";
import type { Playbook, PlaybookStep } from "../fork/playbook-format";
import type { TouchFrame } from "../fork/playbook-geometry";
import type { HidLink } from "../fork/playbook-sender";
import { HOME_PAGES, runPlaybook, type RunnerDeps } from "../fork/playbook-run";
import type { Snapshot, SnapshotNode } from "../fork/playbook-targets";

const screen = { width: 402, height: 874 };
const node = (role: string, x: number, y: number, w: number, h: number, extra: Partial<SnapshotNode> = {}): SnapshotNode =>
  ({ role, frame: { x, y, w, h }, ...extra });

// A small app, with neutral names: home → system picker → editor → result.
const screens: Record<string, Snapshot> = {
  blank: { screen, nodes: [] },
  home: { screen, nodes: [node("text", 16, 784, 370, 56, { label: "choose photo", id: "pick-photo" })] },
  picker: {
    screen,
    nodes: [
      node("button", 20, 92, 36, 36, { label: "Cancel", id: "Cancel" }),
      node("image", 0, 150, 133, 133, { label: "Photo" }),
      node("image", 135, 150, 133, 133, { label: "Photo" }),
    ],
  },
  editor: {
    screen,
    nodes: [
      node("text", 16, 66, 44, 44, { label: "Back" }),
      node("slider", 123, 718, 48, 48),
      node("text", 288, 789, 89, 48, { label: "next" }),
      node("group", 0, 0, 402, 874, { label: "Editor" }), // a container holding everything
    ],
  },
  result: { screen, nodes: [node("text", 307, 791, 52, 46, { label: "save\nSave" })] },
};

/** A fake device: taps move between screens; time only moves when slept. */
function fakeDevice(opts: { snapshotMs?: number; failPlayAt?: number; lateMs?: number } = {}) {
  let at = "blank";
  let clock = 1_000_000;
  const plays: TouchFrame[][] = [];
  const log: string[] = [];
  let snapshots = 0;
  let released = 0;
  const launched: string[] = [];
  const nextScreen = (frames: TouchFrame[]) => {
    const [x, y] = [frames[0]!.x * 402, frames[0]!.y * 874];
    if (at === "home" && y > 784) at = "picker";
    else if (at === "picker" && y > 150 && y < 283) at = "editor";
    else if (at === "editor" && x > 288 && y > 789) at = "result";
  };
  const link: HidLink = {
    async play(frames) {
      if (opts.failPlayAt !== undefined && plays.length === opts.failPlayAt) throw new Error("the simulator did not take the input");
      plays.push(frames);
      if (frames.length === 2) nextScreen(frames);
      return { lateMs: opts.lateMs ?? 3 };
    },
    async button() { at = "home"; },
    release() { released++; },
    close() {},
  };
  const deps: RunnerDeps = {
    async snapshot() {
      snapshots++;
      clock += opts.snapshotMs ?? 0;
      return screens[at]!;
    },
    link,
    async launch(bundleId) { launched.push(bundleId); at = "home"; },
    async appName() { return "Example"; },
    log: (line) => log.push(line),
    async sleep(ms) { clock += ms; },
    now: () => clock,
  };
  return { deps, plays, log, launched, get snapshots() { return snapshots; }, get released() { return released; }, get at() { return at; } };
}

const stroke = (x: number, y: number): PlaybookStep => ({
  type: "drag",
  space: "content",
  contentSize: [822, 1247],
  fit: "contain",
  points: [[x, y, 0], [x + 10, y, 40], [x + 20, y + 5, 80]],
});

function playbook(steps: PlaybookStep[]): Playbook {
  return { version: 1, prepare: { app: { bundleId: "com.example.app" } }, steps };
}

const journey: PlaybookStep[] = [
  { type: "launch" },
  { type: "wait", until: { id: "pick-photo" }, timeout: 5000 },
  { type: "tap", target: { id: "pick-photo" } },
  { type: "wait", until: { role: "image", nth: 1 }, timeout: 5000 },
  { type: "tap", target: { role: "image", nth: 1 } },
  { type: "wait", until: { label: "next" }, timeout: 5000 },
  { type: "drag", space: "screen", points: [[0.364, 0.849, 0], [0.39, 0.849, 300]] },
  { type: "wait", ms: 150 },
  stroke(600, 600),
  { type: "wait", ms: 150 },
  stroke(620, 640),
  { type: "tap", target: { label: "next" } },
  { type: "wait", until: { label: "Save" }, timeout: 5000 },
];

describe("runPlaybook", () => {
  test("plays a whole journey: launch, picker, strokes, result", async () => {
    const device = fakeDevice();
    const result = await runPlaybook(playbook(journey), device.deps);
    expect(result.ok).toBe(true);
    expect(device.launched).toEqual(["com.example.app"]);
    expect(device.at).toBe("result");
    // Taps hit element centers.
    expect(device.plays[0]![0]).toMatchObject({ type: "begin", x: 201 / 402, y: 812 / 874 });
    expect(device.plays[1]![0]).toMatchObject({ x: 201.5 / 402, y: 216.5 / 874 });
    // The stroke lands where contain puts the photo: 402 wide, centered vertically.
    const scale = 402 / 822;
    const top = (874 - 1247 * scale) / 2;
    expect(device.plays[3]![0]!.x).toBeCloseTo((600 * scale) / 402, 9);
    expect(device.plays[3]![0]!.y).toBeCloseTo((top + 600 * scale) / 874, 9);
    expect(device.log).toHaveLength(journey.length);
    expect(device.log[8]).toBe("[ 9/13] drag content, 3 points, 0.08 s");
  });

  test("a run of strokes shares one snapshot; the screen is read again only after a tap", async () => {
    const device = fakeDevice();
    await runPlaybook(playbook(journey), device.deps);
    // One per wait until. The slider drag, the strokes and the tap on next all
    // reuse the editor's snapshot: drags do not change the screen.
    expect(device.snapshots).toBe(4);
  });

  test("records every step's span on the host clock", async () => {
    const device = fakeDevice();
    const result = await runPlaybook(playbook([{ type: "wait", ms: 100 }, { type: "wait", ms: 50, note: "settle" }]), device.deps);
    expect(result.steps).toEqual([
      { index: 0, type: "wait", startedAt: 1_000_000, endedAt: 1_000_100 },
      { index: 1, type: "wait", note: "settle", startedAt: 1_000_100, endedAt: 1_000_150 },
    ]);
  });

  test("a stroke that would start on a button fails the run before any stroke is drawn", async () => {
    const device = fakeDevice();
    // The photo's top-left corner sits at 0,132 pt; put a button over it.
    const editor = screens.editor!;
    const back = editor.nodes[0]!;
    editor.nodes[0] = node("text", 0, 120, 60, 44, { label: "Back" });
    const corner: PlaybookStep = { ...stroke(0, 0), points: [[30, 0, 0], [40, 0, 40]] } as PlaybookStep;
    try {
      const steps = [...journey.slice(0, 6), stroke(600, 600), { type: "wait", ms: 150 } as PlaybookStep, corner, stroke(650, 600)];
      const result = await runPlaybook(playbook(steps), device.deps);
      expect(result).toMatchObject({ ok: false, failedStep: 6, reason: "step 9 would start at 15,132 pt, on Back; a touch there would not draw" });
      expect(device.plays).toHaveLength(2); // the two taps, and no stroke at all
    } finally {
      editor.nodes[0] = back;
    }
  });

  test("a container holding the whole photo is not in a stroke's way", async () => {
    const device = fakeDevice();
    const result = await runPlaybook(playbook([...journey.slice(0, 6), stroke(400, 600)]), device.deps);
    expect(result.ok).toBe(true);
  });

  test("a target that is not there fails the step with what is on screen", async () => {
    const device = fakeDevice();
    const result = await runPlaybook(playbook([{ type: "launch" }, { type: "tap", target: { id: "settings" } }]), device.deps);
    expect(result).toMatchObject({ ok: false, failedStep: 1, reason: 'no element with id "settings" (on screen: "pick-photo")' });
    expect(device.released).toBe(1);
  });

  test("wait until gives up at its timeout", async () => {
    const device = fakeDevice();
    const result = await runPlaybook(playbook([{ type: "launch" }, { type: "wait", until: { label: "Save" }, timeout: 1000 }]), device.deps);
    expect(result).toMatchObject({ ok: false, failedStep: 1, reason: 'label "Save" did not appear after 1000 ms' });
  });

  test("wait until treats a screen that cannot be read yet as not there yet", async () => {
    const device = fakeDevice();
    let failures = 2;
    const snapshot = device.deps.snapshot;
    device.deps.snapshot = async () => {
      if (failures-- > 0) throw new Error("native AX returned 0 elements in 0x0 AX space");
      return snapshot();
    };
    const result = await runPlaybook(playbook([{ type: "launch" }, { type: "wait", until: { id: "pick-photo" }, timeout: 5000 }]), device.deps);
    expect(result.ok).toBe(true);
  });

  test("a screen that stays unreadable says why the wait gave up", async () => {
    const device = fakeDevice();
    device.deps.snapshot = async () => { throw new Error("native AX returned 0 elements in 0x0 AX space"); };
    const result = await runPlaybook(playbook([{ type: "launch" }, { type: "wait", until: { id: "pick-photo" }, timeout: 600 }]), device.deps);
    expect(result).toMatchObject({
      ok: false,
      reason: 'id "pick-photo" did not appear after 600 ms (the screen could not be read: native AX returned 0 elements in 0x0 AX space)',
    });
  });

  test("wait until gone waits for the element to leave", async () => {
    const device = fakeDevice();
    const result = await runPlaybook(playbook([{ type: "launch" }, { type: "wait", until: { id: "pick-photo" }, gone: true, timeout: 600 }]), device.deps);
    expect(result).toMatchObject({ ok: false, reason: 'id "pick-photo" still on screen after 600 ms' });
  });

  test("a pause reads a stale screen meanwhile, and says so when the read takes longer", async () => {
    const device = fakeDevice({ snapshotMs: 450 });
    await runPlaybook(playbook([{ type: "launch" }, { type: "wait", ms: 150 }, { type: "tap", target: { id: "pick-photo" } }]), device.deps);
    expect(device.snapshots).toBe(1);
    expect(device.log).toContain("  note: reading the screen took 600 ms, longer than this 150 ms wait");
  });

  test("a pause before a tap reads the screen again, so the tap sees where things settled", async () => {
    const device = fakeDevice();
    const moving = device.deps.snapshot;
    let reads = 0;
    // The picker slides in: the first read still has the cell low on screen.
    device.deps.snapshot = async () => {
      const snap = await moving();
      if (device.at !== "picker") return snap;
      reads++;
      const dy = reads === 1 ? 300 : 0;
      return { ...snap, nodes: snap.nodes.map((n) => ({ ...n, frame: { ...n.frame, y: n.frame.y + dy } })) };
    };
    const steps: PlaybookStep[] = [
      { type: "launch" },
      { type: "wait", until: { id: "pick-photo" }, timeout: 5000 },
      { type: "tap", target: { id: "pick-photo" } },
      { type: "wait", until: { role: "image", nth: 1 }, timeout: 5000 },
      { type: "wait", ms: 700 },
      { type: "tap", target: { role: "image", nth: 1 } },
    ];
    const result = await runPlaybook(playbook(steps), device.deps);
    expect(result.ok).toBe(true);
    expect(reads).toBe(2);
    expect(device.plays[1]![0]!.y).toBeCloseTo(216.5 / 874, 9);
  });

  test("strokes are checked against the screen after it settles, not mid-transition", async () => {
    const device = fakeDevice();
    const settled = device.deps.snapshot;
    let editorReads = 0;
    // The first read of the editor still holds the previous screen's title,
    // lying where the stroke starts.
    device.deps.snapshot = async () => {
      const snap = await settled();
      if (device.at !== "editor") return snap;
      editorReads++;
      return editorReads === 1 ? { ...snap, nodes: [...snap.nodes, node("text", 0, 400, 402, 60, { label: "pick a photo." })] } : snap;
    };
    const steps: PlaybookStep[] = [...journey.slice(0, 6), { type: "wait", ms: 800 }, stroke(400, 600), { type: "wait", ms: 150 }, stroke(420, 620)];
    const result = await runPlaybook(playbook(steps), device.deps);
    expect(result.ok).toBe(true);
    // Read once by the wait until, once in the pause before the run; never between strokes.
    expect(editorReads).toBe(2);
  });

  test("a stall in the input is recorded on its step and said in the log", async () => {
    const device = fakeDevice({ lateMs: 351 });
    const result = await runPlaybook(playbook([{ type: "launch" }, { type: "tap", target: { id: "pick-photo" } }]), device.deps);
    expect(result.steps[1]).toMatchObject({ lateMs: 351 });
    expect(device.log).toContain("  note: the input stalled for 351 ms in this step (the host was busy); the gesture paused there");
  });

  test("input a few ms late is not a stall", async () => {
    const device = fakeDevice({ lateMs: 12 });
    const result = await runPlaybook(playbook([{ type: "launch" }, { type: "tap", target: { id: "pick-photo" } }]), device.deps);
    expect(result.steps[1]!.lateMs).toBeUndefined();
  });

  test("a run of plain screen drags after a tap reads nothing", async () => {
    const device = fakeDevice({ snapshotMs: 3000 });
    const steps: PlaybookStep[] = [
      ...journey.slice(0, 6),
      { type: "tap", target: { label: "next" } },
      { type: "wait", ms: 600 },
      { type: "drag", space: "screen", points: [[0.45, 0.5, 0], [0.8, 0.5, 300], [0.2, 0.5, 700]] },
    ];
    const result = await runPlaybook(playbook(steps), device.deps);
    expect(result.ok).toBe(true);
    expect(device.snapshots).toBe(3); // the three waits for elements; none for the sweep
    expect(device.log.some((l) => l.includes("reading the screen took"))).toBe(false);
  });

  test("after a run of strokes, the tap that follows needs no new read", async () => {
    const device = fakeDevice();
    const steps: PlaybookStep[] = [
      ...journey.slice(0, 6),
      { type: "wait", ms: 800 },
      stroke(400, 600),
      { type: "wait", ms: 150 },
      stroke(420, 620),
      { type: "wait", ms: 400 },
      { type: "tap", target: { label: "next" } },
    ];
    const result = await runPlaybook(playbook(steps), device.deps);
    expect(result.ok).toBe(true);
    // Three waits for elements, and the read at rest before the strokes. None before the tap.
    expect(device.snapshots).toBe(4);
    expect(device.at).toBe("result");
  });

  test("input the device refuses fails the step and lifts the finger", async () => {
    const device = fakeDevice({ failPlayAt: 0 });
    const result = await runPlaybook(playbook([{ type: "launch" }, { type: "tap", target: { id: "pick-photo" } }]), device.deps);
    expect(result).toMatchObject({ ok: false, failedStep: 1, reason: "the simulator did not take the input" });
    expect(device.released).toBe(1);
  });

  test("a stop request ends the run at the next step", async () => {
    const device = fakeDevice();
    const abort = new AbortController();
    abort.abort();
    const result = await runPlaybook(playbook([{ type: "wait", ms: 10 }]), device.deps, abort.signal);
    expect(result).toMatchObject({ ok: false, failedStep: 0, reason: "stopped" });
  });

  describe("launch from the home screen", () => {
    /** A home screen of pages; the app's icon sits on `iconPage`, 1-based. */
    function springboard(iconPage: number, unreadable = 0) {
      let page = 1;
      let opened = false;
      const plays: TouchFrame[][] = [];
      const buttons: string[] = [];
      const deps: RunnerDeps = {
        async snapshot() {
          if (unreadable-- > 0) throw new Error("Accessibility unavailable on this simulator.");
          if (opened) return screens.home!;
          const icons = [node("button", 121, 289, 68, 91, { label: "Photos", id: "Photos" })];
          if (page === iconPage) icons.push(node("button", 28, 389, 68, 91, { label: "Example", id: "Example" }));
          return { screen, nodes: icons };
        },
        link: {
          async play(frames) {
            plays.push(frames);
            if (frames.length > 2) page++; // a swipe turns the page
            else if (page === iconPage && frames[0]!.y * 874 > 389 && frames[0]!.x * 402 < 96) opened = true;
            return { lateMs: 0 };
          },
          async button(name) { buttons.push(name); page = 1; },
          release() {},
          close() {},
        },
        async launch() { throw new Error("not by simctl"); },
        async appName(id) { return id === "com.example.app" ? "Example" : ""; },
        log: () => {},
        async sleep() {},
        now: (() => { let t = 0; return () => (t += 100); })(),
      };
      return { deps, plays, buttons, get opened() { return opened; } };
    }

    const steps: PlaybookStep[] = [{ type: "launch", from: "home" }, { type: "wait", until: { id: "pick-photo" }, timeout: 5000 }];

    test("goes home, swipes to the icon's page and taps the icon", async () => {
      const sb = springboard(2);
      const result = await runPlaybook(playbook(steps), sb.deps);
      expect(result.ok).toBe(true);
      expect(sb.buttons).toEqual(["home"]);
      expect(sb.plays).toHaveLength(2); // one swipe, one tap
      expect(sb.plays[0]![0]!.x).toBeGreaterThan(sb.plays[0]!.at(-1)!.x); // right to left
      expect(sb.plays[1]![0]).toMatchObject({ type: "begin", x: 62 / 402, y: 434.5 / 874 });
      expect(sb.opened).toBe(true);
    });

    test("waits out a home screen that cannot be read yet", async () => {
      const sb = springboard(1, 3);
      expect((await runPlaybook(playbook(steps), sb.deps)).ok).toBe(true);
    });

    test("an icon on no page fails the step by name", async () => {
      const sb = springboard(99);
      const result = await runPlaybook(playbook(steps), sb.deps);
      expect(result).toMatchObject({ ok: false, failedStep: 0, reason: `no icon named "Example" on the first ${HOME_PAGES} home screen pages` });
      expect(sb.plays).toHaveLength(HOME_PAGES - 1);
    });
  });
});
