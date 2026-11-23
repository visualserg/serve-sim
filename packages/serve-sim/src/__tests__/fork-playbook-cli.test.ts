// Covers the seam in index.ts that registers `serve-sim play`.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const cli = join(import.meta.dir, "..", "index.ts");

function play(...args: string[]) {
  const result = Bun.spawnSync(["bun", cli, "play", ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

describe("serve-sim play", () => {
  test("--check passes a good playbook and lists every problem of a bad one", () => {
    const dir = mkdtempSync(join(tmpdir(), "playbook-cli-"));
    try {
      writeFileSync(join(dir, "playbook.json"), JSON.stringify({ version: 1, steps: [{ type: "wait", ms: 10 }] }));
      expect(play(dir, "--check")).toMatchObject({ code: 0, out: "ok: 1 step\n" });

      writeFileSync(join(dir, "playbook.json"), JSON.stringify({ version: 2, steps: [{ type: "pinch" }] }));
      const bad = play(dir, "--check");
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("has 2 problems:");
      expect(bad.err).toContain('steps[0].type: unknown step "pinch"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a folder without a playbook says so", () => {
    const dir = mkdtempSync(join(tmpdir(), "playbook-cli-"));
    try {
      expect(play(dir, "--check")).toMatchObject({ code: 1 });
      expect(play(dir, "--check").err).toContain("no playbook.json in");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
