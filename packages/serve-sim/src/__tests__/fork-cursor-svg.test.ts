import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { FINGER_CURSOR_SVG, PRESSED_CURSOR_SVG, cursorCss } from "../fork/cursor-svg";

describe("cursor-svg", () => {
  test("the finger cursor is upstream's, unchanged", () => {
    // If upstream restyles its cursor, take the new markup here too.
    const view = readFileSync(join(import.meta.dir, "..", "client", "simulator", "SimulatorView.tsx"), "utf8");
    const upstream = view.match(/const FINGER_CURSOR = `([^`]*)`;/)?.[1];
    expect(upstream).toBe(cursorCss(FINGER_CURSOR_SVG));
  });

  test("the pressed cursor is the same disc, darker and more solid", () => {
    const same = (svg: string) => svg.replace(/fill='[^']*'|stroke='[^']*'/g, "");
    expect(same(PRESSED_CURSOR_SVG)).toBe(same(FINGER_CURSOR_SVG));
    expect(PRESSED_CURSOR_SVG).toContain("fill='rgba(125,125,125,0.6)'");
  });

  test("cursorCss encodes the markup with the hotspot at the centre", () => {
    expect(cursorCss("<svg/>")).toBe('url("data:image/svg+xml,%3Csvg/%3E") 12 12, pointer');
  });
});
