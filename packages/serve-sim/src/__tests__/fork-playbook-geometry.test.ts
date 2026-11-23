import { describe, expect, test } from "bun:test";
import { contains, dragFrames, dragOnScreen, tapFrames, toScreen } from "../fork/playbook-geometry";

const screen = { width: 402, height: 874 };
const whole = { x: 0, y: 0, w: 402, h: 874 };
const close = (actual: number[], expected: number[]) =>
  actual.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, 6));

describe("toScreen", () => {
  test("screen points pass through", () => {
    expect(toScreen([0.25, 0.75], "screen", whole, screen)).toEqual([0.25, 0.75]);
  });

  test("element points are fractions of the target's frame", () => {
    close(toScreen([0.5, 1], "element", { x: 100, y: 200, w: 200, h: 40 }, screen), [200 / 402, 240 / 874]);
  });

  test("a tall photo fills the width and is centered vertically", () => {
    // 822×1247 into 402×874: scale 402/822, height 609.8, top (874-609.8)/2.
    const scale = 402 / 822;
    const top = (874 - 1247 * scale) / 2;
    close(toScreen([0, 0], "content", whole, screen, [822, 1247]), [0, top / 874]);
    close(toScreen([822, 1247], "content", whole, screen, [822, 1247]), [1, (top + 1247 * scale) / 874]);
    close(toScreen([411, 623.5], "content", whole, screen, [822, 1247]), [0.5, 0.5]);
  });

  test("a photo taller than the frame fills the height and is centered horizontally", () => {
    const frame = { x: 0, y: 0, w: 402, h: 400 };
    const scale = 400 / 1000;
    close(toScreen([0, 0], "content", frame, screen, [500, 1000]), [(402 - 500 * scale) / 2 / 402, 0]);
  });

  test("content fits inside the target's frame, offset by its origin", () => {
    const frame = { x: 10, y: 100, w: 200, h: 200 };
    close(toScreen([100, 50], "content", frame, screen, [200, 100]), [(10 + 100) / 402, (100 + 50 + 50) / 874]);
  });
});

describe("dragFrames", () => {
  test("down, a move per 60 Hz tick interpolated by time, then move and lift at the last point", () => {
    const frames = dragFrames([[0, 0, 0], [0.1, 0, 50], [0.1, 0.1, 100]]);
    expect(frames[0]).toEqual({ at: 0, type: "begin", x: 0, y: 0 });
    const moves = frames.filter((f) => f.type === "move");
    expect(moves.map((f) => Math.round(f.at))).toEqual([17, 33, 50, 67, 83, 100]);
    close([moves[0]!.x, moves[0]!.y], [0.1 * (1000 / 60) / 50, 0]);
    close([moves[3]!.x, moves[3]!.y], [0.1, 0.1 * (1000 / 60 * 4 - 50) / 50]);
    expect(frames.at(-1)).toEqual({ at: 100, type: "end", x: 0.1, y: 0.1 });
    expect(frames.at(-2)).toEqual({ at: 100, type: "move", x: 0.1, y: 0.1 });
  });

  test("a drag shorter than a tick still moves to its end before lifting", () => {
    expect(dragFrames([[0.2, 0.2, 0], [0.3, 0.3, 5]])).toEqual([
      { at: 0, type: "begin", x: 0.2, y: 0.2 },
      { at: 5, type: "move", x: 0.3, y: 0.3 },
      { at: 5, type: "end", x: 0.3, y: 0.3 },
    ]);
  });

  test("times never fall", () => {
    const points: Array<[number, number, number]> = Array.from({ length: 50 }, (_, i) => [i / 100, 0.5, i * 3.3]);
    const ats = dragFrames(points).map((f) => f.at);
    expect(ats).toEqual([...ats].sort((a, b) => a - b));
  });
});

describe("tapFrames and helpers", () => {
  test("a tap is a press held for `hold` ms", () => {
    expect(tapFrames([0.5, 0.9], 80)).toEqual([
      { at: 0, type: "begin", x: 0.5, y: 0.9 },
      { at: 80, type: "end", x: 0.5, y: 0.9 },
    ]);
  });

  test("dragOnScreen keeps each point's time", () => {
    expect(dragOnScreen([[0, 0, 0], [1, 1, 40]], "element", { x: 0, y: 0, w: 201, h: 437 }, screen)).toEqual([
      [0, 0, 0],
      [0.5, 0.5, 40],
    ]);
  });

  test("contains includes the edges", () => {
    const r = { x: 10, y: 10, w: 10, h: 10 };
    expect(contains(r, 10, 20)).toBe(true);
    expect(contains(r, 21, 15)).toBe(false);
  });
});
