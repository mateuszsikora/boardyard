import type { TelnetState } from "../db/schema.ts";
import type { SerialEndpoint } from "./endpoint.ts";

const IAC = 255,
  SB = 250,
  SE = 240,
  WILL = 251,
  WONT = 252,
  DO = 253,
  DONT = 254,
  COM = 44;
const supported = [0, 1, 3, COM]; // BINARY, ECHO, SUPPRESS-GO-AHEAD, COM-PORT-OPTION

export function escapeData(bytes: Uint8Array): Uint8Array {
  if (!bytes.includes(IAC)) return bytes;
  const escaped: number[] = [];
  for (const byte of bytes) {
    escaped.push(byte);
    if (byte === IAC) escaped.push(IAC);
  }
  return Uint8Array.from(escaped);
}

type Options = {
  endpoint: Pick<SerialEndpoint, "baud" | "write" | "purge" | "setBaud">;
  send(bytes: Uint8Array): void;
  control(value: number): number;
  onData?(bytes: Uint8Array): void;
  acceptsInput?(): boolean;
  saved?: TelnetState | null;
  save?(state: TelnetState): void;
};

/** One TCP client's Telnet decoder. Only completed option negotiations survive a reconnect. */
export class Rfc2217 {
  #mode: "data" | "iac" | "option" | "sub" | "sub-iac" = "data";
  #verb = 0;
  #resumed: boolean;
  #sub: number[] = [];
  #options: Record<string, boolean>;
  #pending = new Set<string>();
  private readonly io: Options;
  constructor(io: Options) {
    this.io = io;
    this.#options = { ...io.saved?.options };
    this.#resumed = Boolean(io.saved);
    if (!io.saved) {
      for (const [verb, option] of [
        [DO, 0],
        [WILL, COM],
      ] as const) {
        this.#pending.add(this.#key(verb, option));
        io.send(Uint8Array.of(IAC, verb, option));
      }
    }
  }

  receive(bytes: Uint8Array) {
    const data = (part: Uint8Array) => {
      if (part.length && this.io.acceptsInput?.() !== false) this.io.endpoint.write(part, this.io.onData);
    };
    if (this.#mode === "data" && !bytes.includes(IAC)) {
      data(bytes);
      return;
    }
    const decoded = new Uint8Array(bytes.length);
    let used = 0;
    let start = 0;
    for (const byte of bytes) {
      switch (this.#mode) {
        case "data":
          if (byte === IAC) this.#mode = "iac";
          else decoded[used++] = byte;
          break;
        case "iac":
          this.#mode = "data";
          if (byte === IAC) decoded[used++] = byte;
          else if (byte === SB) {
            data(decoded.subarray(start, used));
            start = used;
            this.#sub = [];
            this.#mode = "sub";
          } else if ([DO, DONT, WILL, WONT].includes(byte)) {
            this.#verb = byte;
            this.#mode = "option";
          }
          break;
        case "option":
          this.#negotiate(byte);
          this.#mode = "data";
          break;
        case "sub":
          if (byte === IAC) this.#mode = "sub-iac";
          else if (this.#sub.length < 8) this.#sub.push(byte);
          break;
        case "sub-iac":
          if (byte === SE) {
            this.#command();
            this.#mode = "data";
          } else {
            if (this.#sub.length < 8) this.#sub.push(byte);
            this.#mode = "sub";
          }
      }
    }
    data(decoded.subarray(start, used));
  }

  #key(verb: number, option: number) {
    return (verb === WILL ? "local-" : "remote-") + option;
  }

  #negotiate(option: number) {
    // A fresh pyserial client on an existing lease requests COM but waits for DO BINARY.
    if (this.#resumed && option === COM && this.#verb === WILL) {
      this.#resumed = false;
      this.#pending.add(this.#key(DO, 0));
      this.io.send(Uint8Array.of(IAC, DO, 0));
    }
    const local = this.#verb === DO || this.#verb === DONT;
    const enable = this.#verb === DO || this.#verb === WILL;
    const key = this.#key(local ? WILL : DO, option);
    const accept = enable && supported.includes(option);
    const pending = this.#pending.delete(key);
    if ((enable && !pending) || (!enable && this.#options[key])) {
      this.io.send(Uint8Array.of(IAC, local ? (accept ? WILL : WONT) : accept ? DO : DONT, option));
    }
    if (supported.includes(option) && this.#options[key] !== accept) {
      this.#options[key] = accept;
      this.io.save?.({ options: { ...this.#options } });
    }
    if (accept && option === COM) this.#reply(107, [0]);
  }

  #reply(command: number, payload: number[]) {
    this.io.send(Uint8Array.of(IAC, SB, COM, command, ...escapeData(Uint8Array.from(payload)), IAC, SE));
  }

  #command() {
    const [option, command, value] = this.#sub;
    if (option !== COM || command === undefined) return;
    if (command === 7) {
      this.#reply(107, [0]);
      return;
    }
    if (value === undefined) return;
    if (command === 1 && this.#sub.length === 6) {
      const rate = Buffer.from(this.#sub).readUInt32BE(2);
      // While the lease is busy, the rate is dropped like any agent control change and answered as asked, as
      // SET-CONTROL is: pySerial treats an answer with another rate as fatal. Rate 0 asks for the current one.
      const dropped = this.io.acceptsInput?.() === false;
      if (rate && !dropped) this.io.endpoint.setBaud(rate);
      const ack = Buffer.alloc(4);
      ack.writeUInt32BE(rate && dropped ? rate : this.io.endpoint.baud);
      this.#reply(101, [...ack]);
    } else if (this.#sub.length === 3) {
      // The physical transport opens at 8N1 with no flow control.
      const fixed: Record<number, number> = { 2: 8, 3: 1, 4: 1 };
      if (command in fixed) this.#reply(command + 100, [fixed[command] as number]);
      else if (command === 5) this.#reply(105, [this.io.control(value)]);
      else if (command === 12) {
        if (value !== 1 && value !== 2 && value !== 3) this.#reply(112, [0]);
        else {
          // While a board operation runs, its log keeps every byte: the tty is left alone and only queued writes are
          // cancelled. pySerial treats a purge answered with another value as fatal.
          void this.io.endpoint.purge(value, this.io.acceptsInput?.() !== false).then(
            (ok) => this.#reply(112, [ok ? value : 0]),
            () => this.#reply(112, [0]),
          );
        }
      } else if ([10, 11].includes(command)) {
        this.#reply(command + 100, [value]);
        if (command === 11) this.#reply(107, [0]);
      }
    }
  }
}
