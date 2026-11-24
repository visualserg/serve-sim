import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Playbook } from "../fork/playbook-format";
import type { RunResult } from "../fork/playbook-run";
import { DISPLAY_LATENCY_MS, recordTake, stepLines, takeName, TOUCH_LINGER_MS, TOUCH_MIN_SHOW_MS, touchEvents, uniqueTakeDir } from "../fork/playbook-take";

const playbook: Playbook = {
  version: 1,
  steps: [
    { type: "wait", ms: 10, note: "settle" },
    { type: "drag", space: "screen", points: [[0.1, 0.1, 0], [0.2, 0.2, 30]] },
  ],
};

describe("take names", () => {
  test("local time, zero-padded", () => {
    expect(takeName(new Date(2026, 10, 24, 1, 2, 3))).toBe("take-2026-11-24-01-02-03");
  });

  test("a second take in the same second, or next to a failed one, gets a suffix", () => {
    const taken = new Set(["/out/take-a", "/out/take-a_2-failed"]);
    expect(uniqueTakeDir("/out", "take-a", (p) => taken.has(p))).toBe("/out/take-a_3");
    expect(uniqueTakeDir("/out", "take-b", (p) => taken.has(p))).toBe("/out/take-b");
  });
});

describe("touchEvents", () => {
  test("the finger is drawn through a touch and a moment after it lifts", () => {
    const events = touchEvents([
      { frame: { at: 0, type: "begin", x: 0.1, y: 0.2 }, wallMs: 1_000 },
      { frame: { at: 200, type: "move", x: 0.15, y: 0.2 }, wallMs: 1_200 },
      { frame: { at: 400, type: "end", x: 0.2, y: 0.2 }, wallMs: 1_400 },
    ], 900);
    expect(events).toEqual([
      { t: 0, e: "move", x: 0.5, y: 0.5, over: false, alt: false },
      { t: 100, e: "move", x: 0.1, y: 0.2, over: true, alt: false },
      { t: 300, e: "move", x: 0.15, y: 0.2, over: true, alt: false },
      { t: 500, e: "move", x: 0.2, y: 0.2, over: true, alt: false },
      { t: 500 + TOUCH_LINGER_MS, e: "move", x: 0.2, y: 0.2, over: false, alt: false },
    ]);
  });

  test("a tap stays drawn long enough to be seen", () => {
    const events = touchEvents([
      { frame: { at: 0, type: "begin", x: 0.5, y: 0.9 }, wallMs: 1_000 },
      { frame: { at: 40, type: "end", x: 0.5, y: 0.9 }, wallMs: 1_040 },
    ], 1_000);
    expect(events.at(-1)).toEqual({ t: TOUCH_MIN_SHOW_MS, e: "move", x: 0.5, y: 0.9, over: false, alt: false });
  });

  test("the next touch takes over a finger still lingering, and times never fall", () => {
    const events = touchEvents([
      { frame: { at: 0, type: "begin", x: 0.1, y: 0.1 }, wallMs: 1_000 },
      { frame: { at: 40, type: "end", x: 0.1, y: 0.1 }, wallMs: 1_040 },
      { frame: { at: 0, type: "begin", x: 0.8, y: 0.8 }, wallMs: 1_100 },
      { frame: { at: 40, type: "end", x: 0.8, y: 0.8 }, wallMs: 1_140 },
    ], 1_000);
    const ts = events.map((e) => e.t);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
    // The first finger leaves at 100, when the second lands, not at 250.
    const leaves = events.find((e) => e.e === "move" && !e.over && e.x === 0.1);
    expect(leaves?.t).toBe(100);
  });
});

describe("stepLines", () => {
  test("spans in movie seconds, with the failure on its step", () => {
    const lines = stepLines(playbook, [
      { index: 0, type: "wait", note: "settle", startedAt: 10_500, endedAt: 10_510 },
      { index: 1, type: "drag", startedAt: 10_510, endedAt: 10_545, error: "boom", lateMs: 120 },
    ], 10_000).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([
      { step: 1, type: "wait", note: "settle", start: 0.5, end: 0.51, ok: true },
      { step: 2, type: "drag", start: 0.51, end: 0.545, error: "boom", stalledMs: 120, points: 2 },
    ]);
  });

  test("without a movie clock the spans are null", () => {
    const [line] = stepLines(playbook, [{ index: 0, type: "wait", startedAt: 1, endedAt: 2 }], null).trim().split("\n");
    expect(JSON.parse(line!)).toMatchObject({ start: null, end: null });
  });
});

describe("recordTake", () => {
  let dirs: string[] = [];
  let servers: Array<{ stop(): void }> = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    for (const s of servers) s.stop();
    dirs = [];
    servers = [];
  });

  /** A stand-in for the helper's recording routes; the movie's pts 0 is at `origin`. */
  function recorder(origin = Date.now()) {
    const calls: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        calls.push(`${req.method} ${url.pathname.replace(/.*\/helper\/X\//, "")}${url.search}`);
        if (url.pathname.endsWith("/recording/start")) return Response.json({ recording: true, startedAt: "x", token: "T" });
        if (url.pathname.endsWith("/recording/stop")) return new Response("MOVIE", { headers: { "X-Serve-Sim-Recording": "{}" } });
        if (url.pathname.endsWith("/recording/index")) {
          return new Response(`${JSON.stringify({ type: "header", rotation: 0, clock: { originWall: new Date(origin).toISOString() } })}\n{"type":"footer"}\n`);
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(server);
    return { calls, wsUrl: `ws://127.0.0.1:${server.port}/helper/X/ws` };
  }

  const folder = () => {
    const d = mkdtempSync(join(tmpdir(), "playbook-take-"));
    dirs.push(d);
    return d;
  };

  const ok = (): Promise<RunResult> => Promise.resolve({
    ok: true,
    steps: [{ index: 0, type: "wait", startedAt: Date.now(), endedAt: Date.now() + 10 }],
  });

  test("records around the steps and saves the take's files in its own folder", async () => {
    const rec = recorder();
    const dir = folder();
    const logged: string[] = [];
    const result = await recordTake(dir, playbook, { device: "X", url: "", wsUrl: rec.wsUrl }, {
      log: (l) => logged.push(l),
      play: async (onSent, log) => {
        onSent({ at: 0, type: "begin", x: 0.5, y: 0.5 }, Date.now());
        onSent({ at: 40, type: "end", x: 0.5, y: 0.5 }, Date.now() + 40);
        log("[1/2] wait 10 ms");
        return ok();
      },
      now: () => new Date(2026, 10, 24, 1, 2, 3),
      overlay: (_dir, movie) => movie.replace(".mp4", "-with-cursor.mp4"),
    });
    expect(result).toEqual({
      ok: true,
      dir: join(dir, "out", "take-2026-11-24-01-02-03"),
      movie: "take-2026-11-24-01-02-03.mp4",
      touches: "take-2026-11-24-01-02-03-with-cursor.mp4",
      reason: undefined,
    });
    expect(rec.calls).toEqual([
      "POST recording/start?index=1",
      "POST recording/stop?token=T",
      "GET recording/index?token=T&file=take-2026-11-24-01-02-03.mp4",
    ]);
    expect(readdirSync(result.dir).sort()).toEqual([
      "play.log",
      "pointer-track.json",
      "steps.jsonl",
      "take-2026-11-24-01-02-03.index.jsonl",
      "take-2026-11-24-01-02-03.mp4",
    ]);
    expect(readFileSync(join(result.dir, "take-2026-11-24-01-02-03.mp4"), "utf8")).toBe("MOVIE");
    const track = JSON.parse(readFileSync(join(result.dir, "pointer-track.json"), "utf8"));
    expect(track).toMatchObject({ version: 1, device: "X", movie: "take-2026-11-24-01-02-03.mp4", source: "native", rotation: 0, marker: "finger" });
    expect(typeof track.movieStartedAt).toBe("string");
    expect(track.events.filter((e: { over: boolean }) => e.over)).toHaveLength(2);
    expect(track.events.at(-1)).toMatchObject({ over: false });
    expect(readFileSync(join(result.dir, "play.log"), "utf8")).toBe("[1/2] wait 10 ms\n");
  });

  test("step times come from the index's clock, in movie seconds", async () => {
    const origin = Date.now() + 250;
    const rec = recorder(origin);
    const dir = folder();
    const result = await recordTake(dir, playbook, { device: "X", url: "", wsUrl: rec.wsUrl }, {
      log: () => {},
      play: async () => ({ ok: true, steps: [{ index: 0, type: "wait", startedAt: origin + 1_000, endedAt: origin + 1_250 }] }),
      overlay: () => null,
    });
    const [line] = readFileSync(join(result.dir, "steps.jsonl"), "utf8").trim().split("\n");
    expect(JSON.parse(line!)).toMatchObject({ start: 1, end: 1.25 });
    const track = JSON.parse(readFileSync(join(result.dir, "pointer-track.json"), "utf8"));
    expect(track.movieStartedAt).toBe(new Date(origin).toISOString());
  });

  test("the drawn finger trails the touches by the app's display latency", async () => {
    const rec = recorder();
    const dir = folder();
    const before = Date.now();
    const result = await recordTake(dir, playbook, { device: "X", url: "", wsUrl: rec.wsUrl }, {
      log: () => {},
      play: async () => ok(),
      overlay: () => null,
    });
    const track = JSON.parse(readFileSync(join(result.dir, "pointer-track.json"), "utf8"));
    const startedAt = Date.parse(track.startedAt);
    expect(startedAt).toBeGreaterThanOrEqual(before + DISPLAY_LATENCY_MS);
    expect(startedAt).toBeLessThan(before + DISPLAY_LATENCY_MS + 200);
  });

  test("a failed run still stops the recording, and the folder says failed", async () => {
    const rec = recorder();
    const dir = folder();
    const result = await recordTake(dir, playbook, { device: "X", url: "", wsUrl: rec.wsUrl }, {
      log: () => {},
      play: async () => ({ ok: false, steps: [{ index: 0, type: "wait", startedAt: 1, endedAt: 2, error: "no element" }], failedStep: 0, reason: "no element" }),
      now: () => new Date(2026, 10, 24, 1, 2, 3),
      overlay: () => null,
    });
    expect(result.ok).toBe(false);
    expect(result.dir).toBe(join(dir, "out", "take-2026-11-24-01-02-03-failed"));
    expect(rec.calls.some((c) => c.startsWith("POST recording/stop"))).toBe(true);
    expect(readFileSync(join(result.dir, "play.log"), "utf8")).toContain('step 1 (wait, settle) failed: no element');
  });

  test("a run that throws is a failed take, not a lost recording", async () => {
    const rec = recorder();
    const dir = folder();
    const result = await recordTake(dir, playbook, { device: "X", url: "", wsUrl: rec.wsUrl }, {
      log: () => {},
      play: async () => { throw new Error("socket gone"); },
      overlay: () => null,
    });
    expect(result).toMatchObject({ ok: false, reason: "socket gone" });
    expect(existsSync(join(result.dir, result.movie!))).toBe(true);
  });
});
