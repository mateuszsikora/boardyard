// A driver for tests (plan U6, KTD15): it matches what the esp driver will (docs/spec.md, "Drivers") and answers
// probes from a script the test writes per USB path: a chip with its MAC, a failure, a probe that hangs until its
// deadline, or one the test ends by hand. Like the esp driver, it fingerprints an Espressif USB-Serial/JTAG
// interface by the MAC in its USB serial. Every call is recorded. Documented in docs/features/boards-technical.md.

import type { Fingerprint } from "@boardyard/shared";
import { normalizeMac } from "../boards/identity.ts";
import type { SerialDevice } from "../devices/topology.ts";
import {
  type Driver,
  type DriverCall,
  type DriverCapabilities,
  DriverError,
  type DriverTarget,
  type FlashImage,
  type ProbeResult,
} from "./contract.ts";

/** Espressif's own VID (native USB), the CP2102 and the CH340 / CH9102, as the esp driver matches them. */
export const ESP_USB_IDS: readonly string[] = ["303a:*", "10c4:ea60", "1a86:7523", "1a86:55d4"];

/** The Espressif USB-Serial/JTAG controller, whose USB serial is the chip's MAC. */
const USB_SERIAL_JTAG = "303a:1001";

/** A chip that answers probes. */
export type FakeChip = {
  chip: string;
  mac: string;
  flashSize?: number | null;
  /** What `readEfuse` returns; `{ mac }` by default. */
  efuse?: unknown;
  /** `readEfuse` fails. */
  efuseFails?: boolean;
};

/** How the device at a USB path answers a probe: a chip, a failure, a hang until the deadline, or a wait for `release`. */
export type FakeAnswer = FakeChip | { fail: string } | { hang: true } | { hold: true };

export type FakeCall = {
  op: "probe" | "reset" | "enterBootloader" | "flash" | "erase" | "readEfuse";
  usbPath: string;
  port: string;
  /** Set when the call's signal aborted (its deadline passed, or the caller gave up). */
  aborted: boolean;
};

export type FakeDriverOptions = {
  family?: string;
  /** Default: the device's `vid:pid` is in ESP_USB_IDS. */
  match?: (device: SerialDevice) => boolean;
  capabilities?: DriverCapabilities;
  /** Whether the driver can read eFuses (has `readEfuse`); default true. */
  efuse?: boolean;
};

export function matchesUsbIds(ids: readonly string[], device: SerialDevice): boolean {
  return ids.some((id) => id === `${device.vid}:${device.pid}` || id === `${device.vid}:*`);
}

export class FakeDriver implements Driver {
  readonly family: string;
  readonly capabilities: DriverCapabilities;
  readonly calls: FakeCall[] = [];
  readonly readEfuse?: (target: DriverTarget, call: DriverCall) => Promise<unknown>;
  readonly #match: (device: SerialDevice) => boolean;
  readonly #answers = new Map<string, FakeAnswer>();
  readonly #held = new Map<string, (answer: FakeChip | { fail: string }) => void>();
  /** The chip each USB path's last successful probe found, which `readEfuse` answers for. */
  readonly #probed = new Map<string, FakeChip>();

  constructor(options: FakeDriverOptions = {}) {
    this.family = options.family ?? "esp";
    this.capabilities = options.capabilities ?? { reset: true, bootloader: true, flash: true, power_cycle: "emulated" };
    this.#match = options.match ?? ((device) => matchesUsbIds(ESP_USB_IDS, device));
    if (options.efuse !== false) {
      this.readEfuse = async (target, call) => {
        const record = this.#record("readEfuse", target, call);
        const set = this.#answers.get(target.device.usbPath);
        const answer =
          this.#probed.get(target.device.usbPath) ?? (set !== undefined && "chip" in set ? set : undefined);
        if (answer === undefined) {
          throw new DriverError("failed", "readEfuse", `no chip answers at ${target.device.usbPath}`);
        }
        if (answer.efuseFails === true || record.aborted) {
          throw new DriverError("failed", "readEfuse", "espefuse failed");
        }
        return answer.efuse ?? { mac: answer.mac };
      };
    }
  }

  /** Sets how the device at `usbPath` answers from now on, for this and later plugs at that path. */
  answer(usbPath: string, answer: FakeAnswer): this {
    this.#answers.set(usbPath, answer);
    this.#probed.delete(usbPath);
    return this;
  }

  /** USB paths whose probe waits for `release`. */
  get held(): string[] {
    return [...this.#held.keys()];
  }

  /** Ends the probe of `usbPath` that a `{ hold: true }` answer keeps waiting. */
  release(usbPath: string, answer: FakeChip | { fail: string }): void {
    const resolve = this.#held.get(usbPath);
    if (resolve === undefined) throw new Error(`FakeDriver: no probe waits at ${usbPath}`);
    this.#held.delete(usbPath);
    resolve(answer);
  }

  /** The calls of one kind, in order. */
  callsOf(op: FakeCall["op"]): FakeCall[] {
    return this.calls.filter((call) => call.op === op);
  }

  match(device: SerialDevice): boolean {
    return this.#match(device);
  }

  fingerprintOf(device: SerialDevice): Fingerprint | null {
    if (`${device.vid}:${device.pid}` !== USB_SERIAL_JTAG) return null;
    const mac = normalizeMac(device.serial);
    return mac === null ? null : { kind: "mac", value: mac };
  }

  async probe(target: DriverTarget, call: DriverCall): Promise<ProbeResult> {
    this.#record("probe", target, call);
    const path = target.device.usbPath;
    let answer = this.#answers.get(path);
    if (answer === undefined) throw new DriverError("failed", "probe", `no chip answers at ${path}`);
    if ("hang" in answer) {
      return new Promise((_, reject) => call.signal.addEventListener("abort", () => reject(call.signal.reason)));
    }
    if ("hold" in answer) {
      answer = await new Promise<FakeChip | { fail: string }>((resolve) => this.#held.set(path, resolve));
    }
    if ("fail" in answer) throw new DriverError("failed", "probe", answer.fail);
    const mac = normalizeMac(answer.mac);
    if (mac === null) throw new DriverError("failed", "probe", `not a MAC: ${answer.mac}`);
    this.#probed.set(path, answer);
    return {
      family: this.family,
      chip: answer.chip,
      fingerprint: { kind: "mac", value: mac },
      flashSize: answer.flashSize ?? null,
    };
  }

  async reset(target: DriverTarget, call: DriverCall): Promise<void> {
    this.#record("reset", target, call);
  }

  async enterBootloader(target: DriverTarget, call: DriverCall): Promise<void> {
    this.#record("enterBootloader", target, call);
  }

  async flash(target: DriverTarget, _image: FlashImage, call: DriverCall): Promise<void> {
    this.#record("flash", target, call);
  }

  async erase(target: DriverTarget, call: DriverCall): Promise<void> {
    this.#record("erase", target, call);
  }

  #record(op: FakeCall["op"], target: DriverTarget, call: DriverCall): FakeCall {
    const record: FakeCall = { op, usbPath: target.device.usbPath, port: target.port, aborted: call.signal.aborted };
    call.signal.addEventListener("abort", () => {
      record.aborted = true;
    });
    this.calls.push(record);
    return record;
  }
}
