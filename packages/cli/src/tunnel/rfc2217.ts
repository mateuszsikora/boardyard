// The little RFC2217 the `by` tunnel client needs (plan U18, KTD8): a splitter that cuts a Telnet stream into whole
// units, so a command is never forwarded half; the responder that answers a local client's settings and control
// requests while the WebSocket is down, and replays the latest ones once it is back; and the Telnet side of
// `by monitor`. The server terminates RFC2217 (packages/server/src/tunnel/rfc2217.ts); while connected, the client
// is a byte pipe. Documented in docs/features/cli-technical.md.

export const IAC = 255;
export const SB = 250;
export const SE = 240;
export const WILL = 251;
export const WONT = 252;
export const DO = 253;
export const DONT = 254;
export const BINARY = 0;
export const COM_PORT_OPTION = 44;

/** RFC2217 commands a client sends; the server answers each with the command plus 100. */
export const SET_BAUDRATE = 1;
export const SET_CONTROL = 5;
export const NOTIFY_MODEMSTATE = 7;
export const PURGE_DATA = 12;

/** The options the server accepts: BINARY, ECHO, SUPPRESS-GO-AHEAD and COM-PORT-OPTION. */
const SUPPORTED = new Set([0, 1, 3, COM_PORT_OPTION]);

/** The longest subnegotiation kept; a longer one is dropped whole when it ends. */
const MAX_SUB_BYTES = 1024;

/** One whole piece of a Telnet stream, with the bytes it was sent as. */
export type TelnetUnit =
  | { kind: "data"; raw: Uint8Array; data: Uint8Array }
  | { kind: "option"; raw: Uint8Array; verb: number; option: number }
  | { kind: "sub"; raw: Uint8Array; payload: Uint8Array }
  | { kind: "command"; raw: Uint8Array; command: number };

/**
 * Cuts a Telnet stream into whole units: runs of data (with `IAC IAC` kept escaped in `raw` and unescaped in
 * `data`), `IAC <verb> <option>`, `IAC SB … IAC SE` and other `IAC <command>`. A unit split across chunks is held
 * back until its last byte arrives.
 */
export class TelnetSplitter {
  #mode: "data" | "iac" | "option" | "sub" | "sub-iac" = "data";
  #verb = 0;
  #sub: number[] = [];
  #subRaw: number[] = [];
  /** True once the subnegotiation grew past MAX_SUB_BYTES; it is then dropped when it ends. */
  #overflow = false;

  /** True while a unit has started but not ended. */
  get partial(): boolean {
    return this.#mode !== "data";
  }

  push(bytes: Uint8Array): TelnetUnit[] {
    const units: TelnetUnit[] = [];
    if (this.#mode === "data" && !bytes.includes(IAC)) {
      if (bytes.length > 0) units.push({ kind: "data", raw: bytes, data: bytes });
      return units;
    }
    let raw: number[] = [];
    let data: number[] = [];
    const flush = () => {
      if (raw.length === 0) return;
      units.push({ kind: "data", raw: Uint8Array.from(raw), data: Uint8Array.from(data) });
      raw = [];
      data = [];
    };
    for (const byte of bytes) {
      switch (this.#mode) {
        case "data":
          if (byte === IAC) this.#mode = "iac";
          else {
            raw.push(byte);
            data.push(byte);
          }
          break;
        case "iac":
          this.#mode = "data";
          if (byte === IAC) {
            raw.push(IAC, IAC);
            data.push(IAC);
          } else if (byte === SB) {
            flush();
            this.#sub = [];
            this.#subRaw = [IAC, SB];
            this.#overflow = false;
            this.#mode = "sub";
          } else if (byte === WILL || byte === WONT || byte === DO || byte === DONT) {
            flush();
            this.#verb = byte;
            this.#mode = "option";
          } else {
            flush();
            units.push({ kind: "command", raw: Uint8Array.of(IAC, byte), command: byte });
          }
          break;
        case "option":
          units.push({ kind: "option", raw: Uint8Array.of(IAC, this.#verb, byte), verb: this.#verb, option: byte });
          this.#mode = "data";
          break;
        case "sub":
          this.#keep(byte);
          if (byte === IAC) this.#mode = "sub-iac";
          else if (!this.#overflow) this.#sub.push(byte);
          break;
        case "sub-iac":
          this.#keep(byte);
          if (byte === SE) {
            if (!this.#overflow) {
              units.push({ kind: "sub", raw: Uint8Array.from(this.#subRaw), payload: Uint8Array.from(this.#sub) });
            }
            this.#sub = [];
            this.#subRaw = [];
            this.#mode = "data";
          } else {
            // IAC IAC inside a subnegotiation is a literal 255; anything else is kept as it is, as the server does.
            if (!this.#overflow) this.#sub.push(byte);
            this.#mode = "sub";
          }
          break;
      }
    }
    flush();
    return units;
  }

  #keep(byte: number): void {
    if (this.#overflow) return;
    this.#subRaw.push(byte);
    if (this.#subRaw.length > MAX_SUB_BYTES) {
      this.#overflow = true;
      this.#sub = [];
      this.#subRaw = [];
    }
  }
}

/** Doubles every IAC, as data and subnegotiation payloads are sent. */
export function escapeIac(bytes: Uint8Array): Uint8Array {
  if (!bytes.includes(IAC)) return bytes;
  const escaped: number[] = [];
  for (const byte of bytes) {
    escaped.push(byte);
    if (byte === IAC) escaped.push(IAC);
  }
  return Uint8Array.from(escaped);
}

/** `IAC SB COM-PORT-OPTION <command> <payload, escaped> IAC SE`. */
export function comPortCommand(command: number, payload: readonly number[]): Uint8Array {
  return Uint8Array.from([IAC, SB, COM_PORT_OPTION, command, ...escapeIac(Uint8Array.from(payload)), IAC, SE]);
}

/** A SET-BAUDRATE request or answer for `rate`. */
export function baudCommand(command: number, rate: number): Uint8Array {
  const value = Buffer.alloc(4);
  value.writeUInt32BE(rate >>> 0);
  return comPortCommand(command, [...value]);
}

/** The COM-PORT-OPTION command of a subnegotiation, or null when it is another option's. */
export function comCommandOf(unit: TelnetUnit): { command: number; value: Uint8Array } | null {
  if (unit.kind !== "sub" || unit.payload[0] !== COM_PORT_OPTION || unit.payload.length < 2) return null;
  return { command: unit.payload[1] as number, value: unit.payload.subarray(2) };
}

/** What the responder sends back to the local client, and what it will replay to the server. */
export type Replay = {
  /** The requests to send on the new WebSocket before anything else. */
  requests: Uint8Array[];
  /** The answer commands (101 for the baud rate, 105 for a line) the server sends to them, one per request. */
  answers: number[];
};

/**
 * Stands in for the server while the WebSocket is down (plan KTD8): answers Telnet negotiation and every baud,
 * data size, parity, stop size, control, modem state and purge request at once, the way the server answers them
 * (8N1, no flow control, BREAK off), because pySerial gives up after 3 s without an answer; drops data; and keeps
 * the latest baud rate and DTR and RTS levels requested meanwhile, which `takeReplay` hands over for the server
 * once the WebSocket is back.
 */
export class LocalResponder {
  /** The latest levels the local client asked for, also while connected, for state requests during a gap. */
  #lines = { dtr: false, rts: false };
  #baud: number | null = null;
  /** Requests made during the gap, by kind, in the order of their last change. */
  #changed = new Map<"baud" | "dtr" | "rts", Uint8Array>();
  #options = new Map<string, boolean>();
  #pending = new Set<string>();

  /** Notes what the local client asked of the server while connected, so a later gap answers state requests alike. */
  observe(unit: TelnetUnit): void {
    const com = comCommandOf(unit);
    if (com === null) return;
    if (com.command === SET_BAUDRATE && com.value.length === 4) {
      const rate = Buffer.from(com.value).readUInt32BE(0);
      if (rate > 0) this.#baud = rate;
    } else if (com.command === SET_CONTROL && com.value.length === 1) {
      this.#setLine(com.value[0] as number, false);
    }
  }

  /** Answers one unit from the local client while the WebSocket is down; data gets no answer. */
  answer(unit: TelnetUnit): Uint8Array[] {
    if (unit.kind === "option") return this.#negotiate(unit.verb, unit.option);
    const com = comCommandOf(unit);
    if (com === null) return [];
    const { command, value } = com;
    if (command === NOTIFY_MODEMSTATE) return [comPortCommand(107, [0])];
    if (command === SET_BAUDRATE && value.length === 4) {
      const rate = Buffer.from(value).readUInt32BE(0);
      if (rate > 0) {
        this.#baud = rate;
        this.#changed.delete("baud");
        this.#changed.set("baud", baudCommand(SET_BAUDRATE, rate));
      }
      return [baudCommand(101, this.#baud ?? rate)];
    }
    if (value.length !== 1) return [];
    const byte = value[0] as number;
    switch (command) {
      case 2:
        return [comPortCommand(102, [8])];
      case 3:
      case 4:
        return [comPortCommand(command + 100, [1])];
      case SET_CONTROL:
        return [comPortCommand(105, [this.#setLine(byte, true)])];
      case 10:
        return [comPortCommand(110, [byte])];
      case 11:
        return [comPortCommand(111, [byte]), comPortCommand(107, [0])];
      case PURGE_DATA:
        return [comPortCommand(112, [byte >= 1 && byte <= 3 ? byte : 0])];
      default:
        return [];
    }
  }

  /** The requests to replay once the WebSocket is back, oldest change first; clears them. */
  takeReplay(): Replay {
    const requests: Uint8Array[] = [];
    const answers: number[] = [];
    for (const [kind, request] of this.#changed) {
      requests.push(request);
      answers.push(kind === "baud" ? 101 : 105);
    }
    this.#changed.clear();
    return { requests, answers };
  }

  /** Applies a SET-CONTROL value and returns the server's answer to it (lineControl of the server's tunnel). */
  #setLine(value: number, gap: boolean): number {
    if (value <= 3 || value === 17 || value === 19) return 1;
    if (value >= 13 && value <= 18) return 14;
    if (value >= 4 && value <= 6) return 6;
    if (value === 7) return this.#lines.dtr ? 8 : 9;
    if (value === 10) return this.#lines.rts ? 11 : 12;
    if (value === 8 || value === 9) {
      this.#lines.dtr = value === 8;
      if (gap) this.#remember("dtr", value);
    } else if (value === 11 || value === 12) {
      this.#lines.rts = value === 11;
      if (gap) this.#remember("rts", value);
    }
    return value;
  }

  #remember(line: "dtr" | "rts", value: number): void {
    this.#changed.delete(line);
    this.#changed.set(line, comPortCommand(SET_CONTROL, [value]));
  }

  /**
   * Answers negotiation as the server does: accepts the options it supports and refuses others; a client's WILL
   * COM-PORT-OPTION also gets DO BINARY, which pySerial waits for before it counts the port as open.
   */
  #negotiate(verb: number, option: number): Uint8Array[] {
    const replies: Uint8Array[] = [];
    if (verb === WILL && option === COM_PORT_OPTION && !this.#options.get(`remote-${BINARY}`)) {
      this.#pending.add(`remote-${BINARY}`);
      replies.push(Uint8Array.of(IAC, DO, BINARY));
    }
    const local = verb === DO || verb === DONT;
    const enable = verb === DO || verb === WILL;
    const key = `${local ? "local" : "remote"}-${option}`;
    const accept = enable && SUPPORTED.has(option);
    const pending = this.#pending.delete(key);
    if ((enable && !pending) || (!enable && this.#options.get(key) === true)) {
      replies.push(Uint8Array.of(IAC, local ? (accept ? WILL : WONT) : accept ? DO : DONT, option));
    }
    this.#options.set(key, accept);
    if (accept && local && option === COM_PORT_OPTION) replies.push(comPortCommand(107, [0]));
    return replies;
  }
}

/**
 * The Telnet client of `by monitor`: takes the server's stream, returns the board's bytes, and answers the
 * server's DO BINARY and WILL COM-PORT-OPTION so the session is negotiated like a pySerial one.
 */
export class MonitorTelnet {
  #splitter = new TelnetSplitter();

  /** Resets the parser for a new WebSocket, whose stream starts afresh. */
  reset(): void {
    this.#splitter = new TelnetSplitter();
  }

  receive(bytes: Uint8Array): { data: Uint8Array[]; replies: Uint8Array[] } {
    const data: Uint8Array[] = [];
    const replies: Uint8Array[] = [];
    for (const unit of this.#splitter.push(bytes)) {
      if (unit.kind === "data") data.push(unit.data);
      else if (unit.kind === "option") {
        const accept = SUPPORTED.has(unit.option);
        if (unit.verb === DO) replies.push(Uint8Array.of(IAC, accept ? WILL : WONT, unit.option));
        else if (unit.verb === WILL) replies.push(Uint8Array.of(IAC, accept ? DO : DONT, unit.option));
      }
    }
    return { data, replies };
  }
}
