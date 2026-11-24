#!/usr/bin/env bun
// Records one take of a playbook on a fresh simulator: clones the playbook's
// reference simulator, prepares the clone (status bar, appearance, photos,
// permissions, the app's files, debug overrides and prefs), starts a
// serve-sim helper for it, runs `serve-sim play`, and deletes the clone.
// Every take therefore starts from the same state, and the reference is
// never touched.
//
// fork: lives in scripts/fork/ with the rest of the fork's code. `just play`
// runs it.
//
// Usage:
//   bun run scripts/fork/play-take.ts <folder> [--base <reference>] [--keep]
//
// --base names the reference when the playbook has no `device`; --keep
// leaves the clone booted afterwards, for looking at what went wrong.

import { spawnSync } from "child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { PLAYBOOK_FILE, type Playbook } from "../../src/fork/playbook-format";
import { folderFiles, validatePlaybook } from "../../src/fork/playbook-validate";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const distCli = join(pkg, "dist", "serve-sim.js");
const srcCli = join(pkg, "src", "index.ts");

function fail(message: string): never {
  console.error(`play: ${message}`);
  process.exit(1);
}

/** Run a command; throws with its stderr when it fails. */
function run(cmd: string, args: string[], opts: { quiet?: boolean } = {}): string {
  const result = spawnSync(cmd, args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")}: ${(result.stderr || result.stdout || String(result.error ?? "")).trim()}`);
  }
  if (!opts.quiet && result.stderr.trim()) console.error(result.stderr.trim());
  return result.stdout.trim();
}
const simctl = (...args: string[]) => run("xcrun", ["simctl", ...args]);

// ── arguments and the playbook ────────────────────────────────────────────────
const argv = process.argv.slice(2);
const keep = argv.includes("--keep");
const baseAt = argv.indexOf("--base");
const baseArg = baseAt >= 0 ? argv[baseAt + 1] : undefined;
const folderArg = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--base");
if (!folderArg) fail("usage: play-take.ts <folder> [--base <reference>] [--keep]");
const folder = resolve(folderArg.replace(/^~(?=\/)/, process.env.HOME ?? "~"));

let raw: unknown;
try { raw = JSON.parse(readFileSync(join(folder, PLAYBOOK_FILE), "utf8")); } catch (e) { fail(`cannot read ${join(folder, PLAYBOOK_FILE)}: ${(e as Error).message}`); }
const checked = validatePlaybook(raw, folderFiles(folder));
if (!checked.ok) fail(`the playbook has problems:\n  ${checked.errors.join("\n  ")}`);
const playbook: Playbook = checked.playbook;
const app = playbook.prepare?.app;

// ── the reference ─────────────────────────────────────────────────────────────
interface SimDevice { udid: string; name: string; state: string }
const devices = (JSON.parse(simctl("list", "devices", "-j")) as { devices: Record<string, SimDevice[]> }).devices;
const all = Object.values(devices).flat();
const baseName = baseArg ?? playbook.device ?? fail("the playbook names no reference simulator (device); pass --base <name>");
const matches = all.filter((d) => d.udid === baseName || d.name === baseName);
if (matches.length === 0) fail(`no simulator named ${baseName}; create it with \`just reel-base\``);
if (matches.length > 1) fail(`${matches.length} simulators are named ${baseName}; rename all but one, or pass its udid`);
const base = matches[0]!;
if (base.state !== "Shutdown") fail(`the reference ${base.name} is ${base.state.toLowerCase()}; shut it down first (xcrun simctl shutdown ${base.udid}), it is cloned`);

const pad = (n: number) => String(n).padStart(2, "0");
const now = new Date();
const cloneName = `reel-take-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

console.log(`cloning ${base.name} into ${cloneName}…`);
const udid = simctl("clone", base.udid, cloneName);
let helperStarted = false;
let exitCode = 1;

try {
  simctl("boot", udid);
  run("xcrun", ["simctl", "bootstatus", udid, "-b"], { quiet: true });
  console.log(`booted ${udid}`);

  if (playbook.expect?.language) {
    const languages = run("xcrun", ["simctl", "spawn", udid, "defaults", "read", "-g", "AppleLanguages"], { quiet: true });
    // `defaults` prints a plist array: ( "en-US", ru ). The first entry is the one in use.
    const first = languages.match(/[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*/)?.[0] ?? "";
    if (!first.toLowerCase().startsWith(playbook.expect.language.toLowerCase())) {
      throw new Error(`the reference's language is ${first || "unknown"}, the playbook expects ${playbook.expect.language}; set it on the reference`);
    }
  }

  const prepare = playbook.prepare ?? {};
  if (prepare.statusBar) {
    simctl("status_bar", udid, "override", "--time", prepare.statusBar,
      "--dataNetwork", "wifi", "--wifiMode", "active", "--wifiBars", "3",
      "--cellularMode", "active", "--cellularBars", "4", "--operatorName", "",
      "--batteryState", "discharging", "--batteryLevel", "100");
  }
  if (prepare.appearance) simctl("ui", udid, "appearance", prepare.appearance);
  for (const photo of prepare.photos ?? []) simctl("addmedia", udid, join(folder, photo));
  if (prepare.photos?.length) console.log(`photos: ${prepare.photos.join(", ")}`);

  if (app) {
    let data: string;
    try { data = simctl("get_app_container", udid, app.bundleId, "data"); } catch {
      throw new Error(`${app.bundleId} is not installed on the reference ${base.name}; install it there (just reel-base)`);
    }
    for (const service of app.permissions ?? []) simctl("privacy", udid, "grant", service, app.bundleId);
    const support = join(data, "Library", "Application Support");
    mkdirSync(support, { recursive: true });
    const placed: Record<string, string> = {};
    for (const [name, file] of Object.entries(app.files ?? {})) {
      const dest = join(support, name);
      copyFileSync(join(folder, file), `${dest}.part`);
      renameSync(`${dest}.part`, dest);
      placed[name] = dest;
    }
    const overrides = Object.entries(app.overrides ?? {}).map(([key, value]) =>
      `${key}=${value.replace(/\$\{files\.([^}]*)\}/g, (_, name: string) => placed[name]!)}`);
    const envFile = join(support, "debug-overrides.env");
    if (overrides.length) {
      writeFileSync(`${envFile}.part`, `${overrides.join("\n")}\n`);
      renameSync(`${envFile}.part`, envFile);
      console.log(`overrides: ${overrides.length}`);
    }
    const domain = join(data, "Library", "Preferences", app.bundleId);
    for (const [key, value] of Object.entries(app.prefs ?? {})) {
      const type = typeof value === "boolean" ? "-bool" : typeof value === "number" ? (Number.isInteger(value) ? "-int" : "-float") : "-string";
      run("xcrun", ["simctl", "spawn", udid, "defaults", "write", domain, `flutter.${key}`, type, String(value)]);
    }
  }

  run("node", [distCli, "--detach", "--no-preview", "--quiet", udid], { quiet: true });
  helperStarted = true;

  // The take's input runs on timers that a busy host (the simulator rendering
  // and the recorder encoding at full rate) can delay by hundreds of ms when
  // the process sits at a background QoS. taskpolicy asks for the most timely
  // throughput and latency tiers.
  const player = existsSync("/usr/sbin/taskpolicy")
    ? ["/usr/sbin/taskpolicy", "-t", "0", "-l", "0", "bun"]
    : ["bun"];
  const play = spawnSync(player[0]!, [...player.slice(1), srcCli, "play", folder, "-d", udid], { stdio: "inherit" });
  exitCode = play.status ?? 1;
} catch (error) {
  console.error(`play: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  if (helperStarted) spawnSync("node", [distCli, "--kill", udid], { stdio: "ignore" });
  if (keep) console.log(`kept ${cloneName} (${udid}); delete it with: xcrun simctl delete ${udid}`);
  else {
    spawnSync("xcrun", ["simctl", "shutdown", udid], { stdio: "ignore" });
    spawnSync("xcrun", ["simctl", "delete", udid], { stdio: "ignore" });
  }
}
process.exit(exitCode);
