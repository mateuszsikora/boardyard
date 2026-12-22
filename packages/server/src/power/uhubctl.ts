// Hub port power through uhubctl (plan U29; docs/decisions/boards.md): switching a slot's port off and on, with the
// state read back from the hub after each action, and the `uhubctl` slot backend that uses it for a lease's power
// actions on a slot whose verification found per-port switching. Documented in docs/features/power-technical.md.

import { execFile } from "node:child_process";
import { BoardyardError } from "@boardyard/shared";
import type { SlotBackend } from "./backend.ts";

/** Where a slot's port is: the USB path of its hub (`1-1.2.1`) and the port number on it. */
export type PortAddress = { hubPath: string; port: number };

/** What a hub reports for a port after an action: VBUS switched on, or off. */
export type PortPowerState = "on" | "off";

/**
 * How a hub says it switches port power, from its descriptor: `ppps` port by port, `ganged` all ports together,
 * `nops` not at all. What it says is not what it does (the UH720 says `ppps` and keeps VBUS on).
 */
export type HubMode = "ppps" | "ganged" | "nops";

/** Switches the power of hub ports. */
export interface PortSwitch {
  /**
   * Switches the port on or off and resolves with the state the hub reports afterwards. Rejects with
   * PortSwitchUnavailable when the switch cannot reach the hub: not installed, no access to the USB devices, or a
   * hub it does not handle.
   */
  set(address: PortAddress, state: PortPowerState, signal?: AbortSignal): Promise<PortPowerState>;
  /**
   * How the hub at `hubPath` says it switches its ports, or null when the switch cannot see the hub (no access to
   * the USB devices, or no hub there). Rejects with PortSwitchUnavailable when the switch is not installed.
   */
  describe(hubPath: string, signal?: AbortSignal): Promise<HubMode | null>;
}

/** The port cannot be switched now: no switch is installed, it cannot reach the hub, or the hub is not one it handles. */
export class PortSwitchUnavailable extends Error {
  override readonly name = "PortSwitchUnavailable";
}

/** How long one uhubctl run may take: it talks to the hub and reads the state back, which takes milliseconds. */
export const UHUBCTL_TIMEOUT_MS = 10_000;

/** Runs a program and resolves with its standard output; the error carries `code` (ENOENT) and `stderr`. */
export type Run = (file: string, args: readonly string[], signal?: AbortSignal) => Promise<string>;

const runProgram: Run = (file, args, signal) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: UHUBCTL_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve(stdout);
      },
    );
  });

/**
 * The state uhubctl reports for `port` of the hub at `hubPath` in its output: the last `Port <n>:` line of that hub's
 * last status block (`New status for hub <path> [...]` after an action). `off` when the line says `off`, `on` when it
 * says `power`, null when the output has no such line. Only the USB2 hub at `hubPath` counts; the USB3 half that
 * uhubctl switches with it has another path.
 */
export function parsePortState(output: string, hubPath: string, port: number): PortPowerState | null {
  const location = uhubctlLocation(hubPath);
  let inHub = false;
  let state: PortPowerState | null = null;
  for (const line of output.split("\n")) {
    const hub = /^(?:Current|New) status for hub (\S+) /.exec(line);
    if (hub !== null) {
      inHub = hub[1] === location;
      continue;
    }
    if (!inHub) continue;
    const match = /^\s+Port (\d+): [0-9a-f]{4}\s?(.*)$/i.exec(line);
    if (match === null || Number(match[1]) !== port) continue;
    const words = (match[2] ?? "").split(/\s+/);
    if (words.includes("off")) state = "off";
    else if (words.includes("power")) state = "on";
  }
  return state;
}

/** The location uhubctl gives a hub: its USB path, except a root hub, `usb<bus>`, which is `<bus>`. */
export function uhubctlLocation(hubPath: string): string {
  return /^usb(\d+)$/.exec(hubPath)?.[1] ?? hubPath;
}

/**
 * The mode uhubctl reports for the hub at `hubPath` in its status output (`Current status for hub <location>
 * [<vid:pid>, USB 2.10, 4 ports, ppps]`): the last word of the bracket; null when the output has no such hub.
 */
export function parseHubMode(output: string, hubPath: string): HubMode | null {
  const location = uhubctlLocation(hubPath);
  for (const line of output.split("\n")) {
    const hub = /^(?:Current|New) status for hub (\S+) \[([^\]]*)\]/.exec(line);
    if (hub === null || hub[1] !== location) continue;
    const mode = (hub[2] ?? "").split(",").pop()?.trim();
    if (mode === "ppps" || mode === "ganged" || mode === "nops") return mode;
  }
  return null;
}

/** The PortSwitch of uhubctl when the binary is installed (`uhubctl -v` runs), else undefined. */
export async function findUhubctl(options: { binary?: string; run?: Run } = {}): Promise<PortSwitch | undefined> {
  const binary = options.binary ?? "uhubctl";
  try {
    await (options.run ?? runProgram)(binary, ["-v"]);
  } catch {
    return undefined;
  }
  return uhubctlSwitch(options);
}

/**
 * The PortSwitch that runs uhubctl (`binary`, `uhubctl` on PATH by default): `uhubctl -l <hub> -p <port> -a 0|1 -N`.
 * uhubctl switches the hub's USB3 half too (it pairs them itself), and `-N` keeps it from reading the attached
 * devices' descriptors, which a board in the middle of a reset may not answer.
 */
export function uhubctlSwitch(options: { binary?: string; run?: Run } = {}): PortSwitch {
  const binary = options.binary ?? "uhubctl";
  const run = options.run ?? runProgram;
  return {
    async describe(hubPath, signal) {
      // `-f` lists a hub that does not switch port by port too, so its mode can be read.
      const args = ["-l", uhubctlLocation(hubPath), "-f", "-N"];
      try {
        return parseHubMode(await run(binary, args, signal), hubPath);
      } catch (error) {
        const failure = error as NodeJS.ErrnoException;
        if (failure.code === "ENOENT") throw new PortSwitchUnavailable(`${binary} is not installed`);
        return null;
      }
    },
    async set(address, state, signal) {
      const args = [
        "-l",
        uhubctlLocation(address.hubPath),
        "-p",
        String(address.port),
        "-a",
        state === "on" ? "1" : "0",
        "-N",
      ];
      let output: string;
      try {
        output = await run(binary, args, signal);
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
        if (failure.code === "ENOENT") throw new PortSwitchUnavailable(`${binary} is not installed`);
        const text = `${failure.stdout ?? ""}${failure.stderr ?? ""}`;
        if (/No compatible (devices|smart hubs) detected/i.test(text))
          throw new PortSwitchUnavailable(`${binary} cannot reach hub ${address.hubPath}`);
        throw new Error(`${binary} ${args.join(" ")} failed: ${text.trim() || failure.message}`);
      }
      const after = parsePortState(output, address.hubPath, address.port);
      if (after === null) {
        if (/No compatible (devices|smart hubs) detected/i.test(output))
          throw new PortSwitchUnavailable(`${binary} cannot reach hub ${address.hubPath}`);
        throw new Error(`${binary} did not report port ${address.port} of hub ${address.hubPath}`);
      }
      return after;
    },
  };
}

/**
 * The slot backend of a slot whose verification found per-port switching (backend `uhubctl`, verdict `per-port`):
 * `off` and `on` switch the port and report the state the hub gives back; `cycle` is off, two seconds, on. A hub that
 * does not reach the state asked for fails the action.
 */
export function uhubctlPower(ports: PortSwitch): SlotBackend {
  const set = async (address: PortAddress, state: PortPowerState, signal: AbortSignal) => {
    let after: PortPowerState;
    try {
      after = await ports.set(address, state, signal);
    } catch (error) {
      if (error instanceof PortSwitchUnavailable)
        throw new BoardyardError("capability_missing", { details: { capability: "power" } });
      throw error;
    }
    if (after !== state) throw new Error(`port ${address.port} of hub ${address.hubPath} stayed ${after}`);
    return after;
  };
  return {
    emulated: false,
    async apply(action, context, slot) {
      const address = { hubPath: slot.hubPath, port: slot.port };
      if (action === "cycle") {
        context.changed(await set(address, "off", context.signal));
        await context.wait(2000);
        context.changed(await set(address, "on", context.signal));
      } else {
        context.changed(await set(address, action, context.signal));
      }
    },
  };
}
