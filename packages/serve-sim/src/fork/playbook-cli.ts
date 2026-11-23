// fork: `serve-sim play <folder>`, registered on the CLI by one seam in
// index.ts. The CLI's own state lookup is handed in rather than reimported,
// since it lives inside index.ts.

import type { Command } from "commander";
import { readFileSync } from "fs";
import { join, resolve } from "path";
import { PLAYBOOK_FILE, type Playbook } from "./playbook-format";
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

export function registerPlaybookCommand(program: Command, _deps: PlaybookCliDeps): void {
  program
    .command("play")
    .description("Play a playbook folder on the simulator while recording it (--check: only check the file)")
    .argument("<folder>", "Folder holding playbook.json and the files it names")
    .option("--check", "Check the playbook and exit, touching nothing")
    .option("-d, --device <udid>", "Target a specific simulator (udid or name)")
    .action((folder: string, opts: { check?: boolean; device?: string }) => {
      const playbook = loadPlaybook(folder);
      if (opts.check) {
        console.log(`ok: ${playbook.steps.length} step${playbook.steps.length === 1 ? "" : "s"}`);
        return;
      }
      console.error("serve-sim play: playing is not built yet; use --check");
      process.exit(1);
    });
}
