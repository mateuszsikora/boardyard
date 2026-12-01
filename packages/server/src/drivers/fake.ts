// A driver for tests (plan U6, KTD15): it matches what the esp driver does (docs/spec.md, "Drivers") and answers
// probes from a script the test writes per USB path: a chip with its MAC, a failure, a probe that hangs until its
// deadline, or one the test ends by hand. Like the esp driver, it fingerprints an Espressif USB-Serial/JTAG
// interface by the MAC in its USB serial. Every call is recorded. Documented in docs/features/boards-technical.md.

import type { Fingerprint, InterfaceType } from "@boardyard/shared";
import { normalizeMac } from "../boards/identity.ts";
import type { SerialDevice } from "../devices/topology.ts";
import {
  type Driver,
  type DriverCall,
  type DriverCapabilities,
  DriverError,
  type DriverTarget,
  type FlashImage,
  type FlashOptions,
  type LineStep,
  type ProbeResult,
  type ResetKind,
} from "./contract.ts";
import { ESP_USB_IDS, matchesUsbIds, usbSerialJtagFingerprint } from "./esp/driver.ts";
import { resetLines } from "./esp/reset.ts";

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
  /** What a `flash` call wrote, and its options. */
  image?: FlashImage;
  options?: FlashOptions;
};

export type FakeDriverOptions = {
  family?: string;
  /** Default: the device's `vid:pid` is in ESP_USB_IDS. */
  match?: (device: SerialDevice) => boolean;
  capabilities?: DriverCapabilities;
  /** Whether the driver can read eFuses (has `readEfuse`); default true. */
  efuse?: boolean;
  /** Whether the driver offers the esp driver's DTR/RTS reset sequences (`resetLines`); default true. */
  lines?: boolean;
};

export class FakeDriver implements Driver {
  readonly family: string;
  readonly capabilities: DriverCapabilities;
  readonly calls: FakeCall[] = [];
  readonly readEfuse?: (target: DriverTarget, call: DriverCall) => Promise<unknown>;
  readonly resetLines?: (type: InterfaceType, kind: ResetKind) => readonly LineStep[] | null;
  /** Calls that fail once, by kind, with their message (see `failNext`). */
  readonly #failures = new Map<FakeCall["op"], string>();
  /** Calls that wait, by kind, until the test resolves them (see `holdNext`). */
  readonly #holds = new Map<FakeCall["op"], Promise<void>>();
  readonly #match: (device: SerialDevice) => boolean;
  readonly #answers = new Map<string, FakeAnswer>();
  readonly #held = new Map<string, (answer: FakeChip | { fail: string }) => void>();
  /** The chip each USB path's last successful probe found, which `readEfuse` answers for. */
  readonly #probed = new Map<string, FakeChip>();

  constructor(options: FakeDriverOptions = {}) {
    this.family = options.family ?? "esp";
    this.capabilities = options.capabilities ?? { reset: true, bootloader: true, flash: true, power_cycle: "emulated" };
    this.#match = options.match ?? ((device) => matchesUsbIds(ESP_USB_IDS, device));
    if (options.lines !== false) this.resetLines = resetLines;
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

  /** The next `reset`, `enterBootloader`, `flash` or `erase` call fails with `message`, as esptool would. */
  failNext(op: "reset" | "enterBootloader" | "flash" | "erase", message: string): this {
    this.#failures.set(op, message);
    return this;
  }

  /** The next call of `op` waits until the returned function is called (or its signal aborts). */
  holdNext(op: "reset" | "enterBootloader" | "flash" | "erase"): () => void {
    let release = () => {};
    this.#holds.set(
      op,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    return () => release();
  }

  /** The calls of one kind, in order. */
  callsOf(op: FakeCall["op"]): FakeCall[] {
    return this.calls.filter((call) => call.op === op);
  }

  match(device: SerialDevice): boolean {
    return this.#match(device);
  }

  fingerprintOf(device: SerialDevice): Fingerprint | null {
    return usbSerialJtagFingerprint(device);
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
    await this.#outcome("reset", call);
  }

  async enterBootloader(target: DriverTarget, call: DriverCall): Promise<void> {
    this.#record("enterBootloader", target, call);
    await this.#outcome("enterBootloader", call);
  }

  async flash(target: DriverTarget, image: FlashImage, call: DriverCall, options: FlashOptions = {}): Promise<void> {
    const record = this.#record("flash", target, call);
    record.image = image;
    record.options = options;
    await this.#outcome("flash", call);
  }

  async erase(target: DriverTarget, call: DriverCall): Promise<void> {
    this.#record("erase", target, call);
    await this.#outcome("erase", call);
  }

  /** Waits for a held call, then fails it when `failNext` asked for that. */
  async #outcome(op: FakeCall["op"], call: DriverCall): Promise<void> {
    const held = this.#holds.get(op);
    if (held !== undefined) {
      this.#holds.delete(op);
      await Promise.race([
        held,
        new Promise((_, reject) => call.signal.addEventListener("abort", () => reject(call.signal.reason))),
      ]);
    }
    const failure = this.#failures.get(op);
    if (failure === undefined) return;
    this.#failures.delete(op);
    throw new DriverError("failed", op, failure);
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
