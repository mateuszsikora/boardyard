import { BoardyardError } from "@boardyard/shared";
import { describe, expect, it, vi } from "vitest";
import type { PowerSlot } from "../../src/power/backend.ts";
import { backendFor, unreachablePower } from "../../src/power/backend.ts";
import {
  findUhubctl,
  type PortSwitch,
  PortSwitchUnavailable,
  parseHubMode,
  parsePortState,
  type Run,
  uhubctlLocation,
  uhubctlPower,
  uhubctlSwitch,
} from "../../src/power/uhubctl.ts";
import { isUnder } from "../../src/power/verification.ts";

// uhubctl 2.5.0 on the Raspberry Pi 4 with the UH720, switching slot 1-1.2:3 (recorded 2026-12-06).
const OFF = `Current status for hub 1-1.2 [0bda:5411, USB 2.10, 4 ports, ppps]
  Port 3: 0100 power
Sent power off request
New status for hub 1-1.2 [0bda:5411, USB 2.10, 4 ports, ppps]
  Port 3: 0000 off
Current status for hub 2-2 [0bda:0411, USB 3.00, 4 ports, ppps]
  Port 3: 02a0 power 5gbps Rx.Detect
Sent power off request
New status for hub 2-2 [0bda:0411, USB 3.00, 4 ports, ppps]
  Port 3: 00a0 off
`;
const ON = `Current status for hub 1-1.2.1 [0bda:5411, USB 2.10, 4 ports, ppps]
  Port 1: 0000 off
Sent power on request
New status for hub 1-1.2.1 [0bda:5411, USB 2.10, 4 ports, ppps]
  Port 1: 0101 power connect [1a86:7523]
Current status for hub 2-2.1 [0bda:0411, USB 3.00, 4 ports, ppps]
  Port 1: 00a0 off
Sent power on request
New status for hub 2-2.1 [0bda:0411, USB 3.00, 4 ports, ppps]
  Port 1: 02a0 power 5gbps Rx.Detect
`;

describe("uhubctl", () => {
  it("reads the state of the USB2 hub's port from the last status uhubctl printed", () => {
    expect(parsePortState(OFF, "1-1.2", 3)).toBe("off");
    expect(parsePortState(ON, "1-1.2.1", 1)).toBe("on");
    expect(parsePortState(ON, "1-1.2.1", 2)).toBeNull();
    expect(parsePortState(ON, "1-1.2", 1)).toBeNull();
  });

  it("runs uhubctl for one port of one hub, without reading the devices' descriptors", async () => {
    const run = vi.fn<Run>(async () => OFF);
    expect(await uhubctlSwitch({ run }).set({ hubPath: "1-1.2", port: 3 }, "off")).toBe("off");
    expect(run).toHaveBeenCalledWith("uhubctl", ["-l", "1-1.2", "-p", "3", "-a", "0", "-N"], undefined);
  });

  it("reports a missing uhubctl and a hub without per-port switching as unavailable", async () => {
    const missing: Run = async () => {
      throw Object.assign(new Error("spawn uhubctl ENOENT"), { code: "ENOENT" });
    };
    await expect(uhubctlSwitch({ run: missing }).set({ hubPath: "1-1", port: 1 }, "off")).rejects.toBeInstanceOf(
      PortSwitchUnavailable,
    );
    const noHub: Run = async () => {
      throw Object.assign(new Error("exit 1"), {
        code: 1,
        stdout: "",
        stderr: "No compatible devices detected at location 1-1!\n",
      });
    };
    await expect(uhubctlSwitch({ run: noHub }).set({ hubPath: "1-1", port: 1 }, "off")).rejects.toBeInstanceOf(
      PortSwitchUnavailable,
    );
  });

  it("cycles a per-port slot: off, two seconds, on, with the state the hub reports", async () => {
    const calls: string[] = [];
    const ports: PortSwitch = {
      describe: async () => "ppps",
      async set(address, state) {
        calls.push(`${address.hubPath}:${address.port} ${state}`);
        return state;
      },
    };
    const changed = vi.fn();
    const wait = vi.fn(async () => {});
    const slot = { hubPath: "1-1.2", port: 3 } as PowerSlot;
    const context = { signal: new AbortController().signal, reset: vi.fn(), changed, wait };
    await uhubctlPower(ports).apply("cycle", context, slot);
    expect(calls).toEqual(["1-1.2:3 off", "1-1.2:3 on"]);
    expect(wait).toHaveBeenCalledWith(2000);
    expect(changed.mock.calls).toEqual([["off"], ["on"]]);
    expect(context.reset).not.toHaveBeenCalled();
  });

  it("fails an action the hub did not carry out", async () => {
    const stuck: PortSwitch = { set: async () => "on", describe: async () => "ppps" };
    const context = { signal: new AbortController().signal, reset: vi.fn(), changed: vi.fn(), wait: vi.fn() };
    await expect(uhubctlPower(stuck).apply("off", context, { hubPath: "1-1.2", port: 3 } as PowerSlot)).rejects.toThrow(
      "stayed on",
    );
  });

  it("names a root hub by its bus, as uhubctl does, and finds a port of it in the output", async () => {
    expect(uhubctlLocation("usb1")).toBe("1");
    expect(uhubctlLocation("1-1.2")).toBe("1-1.2");
    const root =
      "Current status for hub 1 [1d6b:0002, USB 2.00, 1 ports, ppps]\n  Port 1: 0503 power highspeed enable connect\n";
    expect(parsePortState(root, "usb1", 1)).toBe("on");
    const run = vi.fn<Run>(async () => root);
    await uhubctlSwitch({ run }).set({ hubPath: "usb1", port: 1 }, "on");
    expect(run.mock.calls[0]?.[1]).toEqual(["-l", "1", "-p", "1", "-a", "1", "-N"]);
    expect(isUnder("usb1", "1-4.2")).toBe(true);
    expect(isUnder("usb1", "2-4")).toBe(false);
    expect(isUnder("1-1.2", "1-1.2.1.3")).toBe(true);
    expect(isUnder("1-1.2", "1-1.20")).toBe(false);
  });

  it("reads how a hub says it switches its ports, and sees none when uhubctl cannot reach it", async () => {
    expect(parseHubMode(OFF, "1-1.2")).toBe("ppps");
    expect(parseHubMode("Current status for hub 3-1 [05e3:0610, USB 2.00, 4 ports, ganged]\n", "3-1")).toBe("ganged");
    expect(parseHubMode(OFF, "1-1.2.1")).toBeNull();
    const run = vi.fn<Run>(async () => OFF);
    expect(await uhubctlSwitch({ run }).describe("1-1.2")).toBe("ppps");
    expect(run).toHaveBeenCalledWith("uhubctl", ["-l", "1-1.2", "-f", "-N"], undefined);
    const fails: Run = async () => {
      throw Object.assign(new Error("exit 1"), {
        code: 1,
        stderr: "No compatible devices detected at location 1-1.2!",
      });
    };
    expect(await uhubctlSwitch({ run: fails }).describe("1-1.2")).toBeNull();
  });

  it("offers a port switch only when uhubctl is installed", async () => {
    expect(await findUhubctl({ run: async () => "2.6.0\n" })).toBeDefined();
    const missing: Run = async () => {
      throw Object.assign(new Error("spawn uhubctl ENOENT"), { code: "ENOENT" });
    };
    expect(await findUhubctl({ run: missing })).toBeUndefined();
  });

  it("gives a per-port uhubctl slot no way to switch on a server without a port switch", async () => {
    const slot = { hubPath: "1-1.2", port: 3, powerBackend: "uhubctl", powerVerdict: "per-port" } as PowerSlot;
    expect(backendFor(slot)).toBe(unreachablePower);
    const context = { signal: new AbortController().signal, reset: vi.fn(), changed: vi.fn(), wait: vi.fn() };
    await expect(backendFor(slot).apply("cycle", context, slot)).rejects.toBeInstanceOf(BoardyardError);
    expect(context.reset).not.toHaveBeenCalled();
    expect(backendFor(slot, { set: async (_a, state) => state, describe: async () => "ppps" }).emulated).toBe(false);
  });
});
