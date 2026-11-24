// fork: `serve-sim play <folder>`, registered on the CLI by one seam in
// index.ts. The CLI's own state lookup is handed in rather than reimported,
// since it lives inside index.ts.

import type { Command } from "commander";
import { readFileSync } from "fs";
import { join, resolve } from "path";
import { PLAYBOOK_FILE, type Playbook } from "./playbook-format";
import type { TouchFrame } from "./playbook-geometry";
import { folderFiles, validatePlaybook } from "./playbook-validate";

/** What `play` needs from the running server of a device. */
export interface PlaybookServer {
  device: string;
  url: string;
  wsUrl: string;
  inputAck?: boolean;
}

export interface PlaybookCliDeps {
  /** The live server for this simulator (or the first one, without a udid). */
  serverFor(device?: string): PlaybookServer | null;
}

/** Read and check a playbook folder; errors are printed and the process exits 1. */
export function loadPlaybook(folder: string): Playbook {
  const dir = resolve(folder);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, PLAYBOOK_FILE), "utf8"));
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT"
      ? `no ${PLAYBOOK_FILE} in ${dir}`
      : `${PLAYBOOK_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
    console.error(`serve-sim play: ${reason}`);
    process.exit(1);
  }
  const result = validatePlaybook(raw, folderFiles(dir));
  if (!result.ok) {
    console.error(`serve-sim play: ${join(dir, PLAYBOOK_FILE)} has ${result.errors.length} problem${result.errors.length === 1 ? "" : "s"}:`);
    for (const line of result.errors) console.error(`  ${line}`);
    process.exit(1);
  }
  return result.playbook;
}

export function registerPlaybookCommand(program: Command, deps: PlaybookCliDeps): void {
  program
    .command("play")
    .description("Play a playbook folder on the simulator while recording it, into <folder>/out/take-<time>/")
    .argument("<folder>", "Folder holding playbook.json and the files it names")
    .option("--check", "Check the playbook and exit, touching nothing")
    .option("--no-record", "Play the steps without recording (while working on a playbook)")
    .option("-d, --device <udid>", "Target a specific simulator by udid (default: the first running server)")
    .action(async (folder: string, opts: { check?: boolean; record: boolean; device?: string }) => {
      const playbook = loadPlaybook(folder);
      if (opts.check) {
        console.log(`ok: ${playbook.steps.length} step${playbook.steps.length === 1 ? "" : "s"}`);
        return;
      }
      const server = deps.serverFor(opts.device);
      if (!server) {
        console.error(`serve-sim play: no serve-sim server${opts.device ? ` for ${opts.device}` : ""}. Start one first: serve-sim --detach${opts.device ? ` ${opts.device}` : ""}`);
        process.exit(1);
      }
      process.exitCode = await play(resolve(folder), playbook, server, opts.record);
    });
}

async function play(folder: string, playbook: Playbook, server: PlaybookServer, record: boolean): Promise<number> {
  const { connectDevice } = await import("./playbook-device");
  const { runPlaybook } = await import("./playbook-run");
  const { recordTake } = await import("./playbook-take");
  let onSent: ((frame: TouchFrame, wallMs: number) => void) | undefined;
  const runner = await connectDevice(server, {
    log: (line) => console.log(line),
    onSent: (frame, wallMs) => onSent?.(frame, wallMs),
  });
  const abort = new AbortController();
  const onSigint = () => {
    console.error("serve-sim play: stopping");
    abort.abort();
    runner.link.release();
  };
  process.once("SIGINT", onSigint);
  const failed = (failedStep: number, reason: string) => {
    const step = playbook.steps[failedStep];
    console.error(`serve-sim play: ${step ? `step ${failedStep + 1} (${step.type}${step.note ? `, ${step.note}` : ""}) failed: ` : ""}${reason}`);
  };
  try {
    // A freshly booted simulator can't be read for a while (about 10 s on a
    // new clone). Waited out before the recording starts, it stays out of
    // the movie; the steps would wait anyway.
    await screenReadable(runner);
    if (!record) {
      const result = await runPlaybook(playbook, runner, abort.signal);
      if (!result.ok) { failed(result.failedStep, result.reason); return 1; }
      const seconds = (result.steps.at(-1)!.endedAt - result.steps[0]!.startedAt) / 1000;
      console.log(`played ${result.steps.length} steps in ${seconds.toFixed(1)} s`);
      return 0;
    }
    const take = await recordTake(folder, playbook, server, {
      log: (line) => console.log(line),
      play: (sent, log) => {
        onSent = sent;
        return runPlaybook(playbook, { ...runner, log }, abort.signal);
      },
    });
    console.log(`${take.ok ? "take saved" : "failed take saved"}: ${take.dir}`);
    if (take.touches) console.log(`  with touches: ${take.touches}`);
    return take.ok ? 0 : 1;
  } catch (error) {
    console.error(`serve-sim play: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    process.off("SIGINT", onSigint);
    runner.link.close();
  }
}

/** How long `play` waits for the screen to become readable before starting anyway. */
const READABLE_WITHIN_MS = 30_000;

async function screenReadable(runner: { snapshot(): Promise<unknown>; sleep(ms: number): Promise<void>; now(): number }): Promise<void> {
  const deadline = runner.now() + READABLE_WITHIN_MS;
  let said = false;
  for (;;) {
    try {
      await runner.snapshot();
      return;
    } catch {
      if (runner.now() >= deadline) return;
      if (!said) console.log("waiting for the simulator's screen to be readable…");
      said = true;
      await runner.sleep(500);
    }
  }
}
