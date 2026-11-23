// fork: the real device behind a playbook run: the running server's HID
// socket, its accessibility snapshot, and `simctl launch`.

import { execFile } from "child_process";
import { promisify } from "util";
import { axAgentUrlForWsUrl, requestAxAgent } from "../ax-cli";
import type { AgentSnapshot } from "../ax-refs";
import { simctlArguments } from "../simctl";
import { cliInputOrientation, configUrlForWsUrl } from "../touch-remap";
import type { PlaybookServer } from "./playbook-cli";
import type { TouchFrame } from "./playbook-geometry";
import type { RunnerDeps } from "./playbook-run";
import { openHidLink } from "./playbook-sender";
import type { Snapshot } from "./playbook-targets";

const execFileAsync = promisify(execFile);

export interface DeviceOptions {
  log(line: string): void;
  onSent?: (frame: TouchFrame, wallMs: number) => void;
}

/** Connect to a device's server; the caller closes `deps.link` when done. */
export async function connectDevice(server: PlaybookServer, options: DeviceOptions): Promise<RunnerDeps> {
  const headers: Record<string, string> = {};
  const configUrl = configUrlForWsUrl(server.wsUrl);
  let orientation;
  if (configUrl) {
    try {
      const res = await fetch(configUrl, { signal: AbortSignal.timeout(2000) });
      if (res.ok) orientation = cliInputOrientation(await res.json());
    } catch {
      // No config: send coordinates as they are, like the CLI does.
    }
  }
  const link = await openHidLink({ wsUrl: server.wsUrl, headers, inputAck: server.inputAck === true, orientation, onSent: options.onSent });
  const snapshotUrl = axAgentUrlForWsUrl(server.wsUrl, "snapshot");
  if (!snapshotUrl) throw new Error(`cannot derive the accessibility endpoint from ${server.wsUrl}`);

  return {
    link,
    async snapshot(): Promise<Snapshot> {
      return (await requestAxAgent(snapshotUrl, { headers })) as AgentSnapshot as Snapshot;
    },
    async launch(bundleId: string) {
      try {
        await execFileAsync("xcrun", simctlArguments(["launch", "--terminate-running-process", server.device, bundleId]));
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr?.trim();
        throw new Error(`could not launch ${bundleId}: ${stderr || (error instanceof Error ? error.message : String(error))}`);
      }
    },
    log: options.log,
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}
