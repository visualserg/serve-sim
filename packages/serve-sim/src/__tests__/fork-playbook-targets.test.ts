import { describe, expect, test } from "bun:test";
import { elementsAt, findTarget, labelMatches, type Snapshot } from "../fork/playbook-targets";

// Shaped like real snapshots of a Flutter app and the system photo picker,
// with neutral names.
const editor: Snapshot = {
  screen: { width: 402, height: 874 },
  nodes: [
    { role: "text", label: "Back", frame: { x: 16, y: 66, w: 44, h: 44 } },
    { role: "slider", frame: { x: 123, y: 718, w: 48, h: 48 } },
    { role: "text", label: "undo\nUndo", frame: { x: 33, y: 791, w: 48, h: 44 } },
    { role: "text", label: "clear\nClear", frame: { x: 97, y: 791, w: 48, h: 44 } },
    { role: "text", label: "next", id: "done-button", frame: { x: 288, y: 789, w: 89, h: 48 } },
  ],
};

const picker: Snapshot = {
  screen: { width: 402, height: 874 },
  nodes: [
    { role: "button", label: "Cancel", id: "Cancel", frame: { x: 20, y: 92, w: 36, h: 36 } },
    { role: "image", label: "Photo", id: "GridCell", frame: { x: 0, y: 150, w: 133, h: 133 } },
    { role: "image", label: "Photo", id: "GridCell", frame: { x: 135, y: 150, w: 133, h: 133 } },
    { role: "image", label: "Photo", id: "GridCell", frame: { x: 269, y: 150, w: 133, h: 133 } },
  ],
};

describe("findTarget", () => {
  test("by id, with the center as screen fractions", () => {
    expect(findTarget(editor, { id: "done-button" })).toEqual({
      ok: true,
      frame: { x: 288, y: 789, w: 89, h: 48 },
      center: [332.5 / 402, 813 / 874],
    });
  });

  test("by one line of a merged label", () => {
    const match = findTarget(editor, { label: "Undo" });
    expect(match.ok && match.frame.x).toBe(33);
  });

  test("by role and index", () => {
    const match = findTarget(picker, { role: "image", nth: 1 });
    expect(match.ok && match.frame.x).toBe(135);
    expect(findTarget(editor, { role: "slider" }).ok).toBe(true);
  });

  test("role and index count in reading order, whatever the tree's order", () => {
    const shuffled: Snapshot = { ...picker, nodes: [picker.nodes[3]!, picker.nodes[0]!, picker.nodes[2]!, picker.nodes[1]!] };
    const first = findTarget(shuffled, { role: "image", nth: 0 });
    expect(first.ok && first.frame.x).toBe(0);
    const third = findTarget(shuffled, { role: "image", nth: 2 });
    expect(third.ok && third.frame.x).toBe(269);
  });

  test("a point needs no element", () => {
    expect(findTarget(editor, { point: [0.5, 0.25] })).toEqual({
      ok: true,
      frame: { x: 201, y: 218.5, w: 0, h: 0 },
      center: [0.5, 0.25],
    });
  });

  test("nothing found names what is there", () => {
    expect(findTarget(editor, { id: "remove" })).toEqual({
      ok: false,
      reason: 'no element with id "remove" (on screen: "done-button")',
    });
    expect(findTarget(editor, { label: "Save" })).toEqual({
      ok: false,
      reason: 'no element with label "Save" (on screen: "Back", "undo / Undo", "clear / Clear", "next")',
    });
    expect(findTarget(picker, { role: "image", nth: 3 })).toEqual({
      ok: false,
      reason: "no role image #3: 3 elements with role image on screen",
    });
  });

  test("more than one match is an error, never the first of them", () => {
    const match = findTarget(picker, { id: "GridCell" });
    expect(match).toEqual({
      ok: false,
      reason: '3 elements with id "GridCell" (at 0,150; 135,150; 269,150); make the target unique',
    });
  });
});

describe("labelMatches and elementsAt", () => {
  test("whole label or one trimmed line", () => {
    expect(labelMatches("compare\nCompare", "Compare")).toBe(true);
    expect(labelMatches("compare\nCompare", "compare\nCompare")).toBe(true);
    expect(labelMatches("Compare all", "Compare")).toBe(false);
    expect(labelMatches(undefined, "x")).toBe(false);
  });

  test("elementsAt lists what lies under a point, except the target", () => {
    expect(elementsAt(editor, 140, 740).map((n) => n.role)).toEqual(["slider"]);
    expect(elementsAt(editor, 200, 400)).toEqual([]);
    expect(elementsAt(editor, 300, 800, { x: 288, y: 789, w: 89, h: 48 })).toEqual([]);
  });
});
