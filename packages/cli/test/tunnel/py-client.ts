// A TCP client of `by`'s local tunnel port that behaves like pySerial's rfc2217:// port: it negotiates BINARY and
// COM-PORT-OPTION, and each request waits up to 3 s for its answer, as pySerial does before it raises.

import { once } from "node:events";
import { connect, type Socket } from "node:net";
import {
  COM_PORT_OPTION,
  comPortCommand,
  DO,
  IAC,
  SET_BAUDRATE,
  TelnetSplitter,
  WILL,
  WONT,
} from "../../src/tunnel/rfc2217.ts";

/** pySerial's wait for an answer to a setting before it raises. */
export const PYSERIAL_TIMEOUT_MS = 3000;

export class PyClient {
  readonly socket: Socket;
  /** The board's bytes, as latin1 text. */
  data = "";
  /** COM-PORT-OPTION answers received, as [command, ...value]. */
  readonly answers: number[][] = [];
  closed = false;
  readonly #splitter = new TelnetSplitter();

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (bytes) => {
      for (const unit of this.#splitter.push(bytes as Buffer)) {
        if (unit.kind === "data") this.data += Buffer.from(unit.data).toString("latin1");
        else if (unit.kind === "sub" && unit.payload[0] === COM_PORT_OPTION)
          this.answers.push([...unit.payload.slice(1)]);
        else if (unit.kind === "option" && unit.verb === DO) {
          socket.write(
            Uint8Array.of(IAC, unit.option === 0 || unit.option === COM_PORT_OPTION ? WILL : WONT, unit.option),
          );
        }
      }
    });
    socket.on("close", () => {
      this.closed = true;
    });
    socket.on("error", () => {});
  }

  /** Connects and sends pySerial's opening requests. */
  static async open(port: number): Promise<PyClient> {
    const socket = connect(port, "127.0.0.1");
    await once(socket, "connect");
    const client = new PyClient(socket);
    socket.write(Uint8Array.of(IAC, WILL, COM_PORT_OPTION, IAC, DO, COM_PORT_OPTION));
    return client;
  }

  /** Sends a COM-PORT-OPTION request and waits for its answer, as pySerial would; throws when none comes in time. */
  async request(command: number, value: readonly number[]): Promise<number[]> {
    const before = this.answers.length;
    this.socket.write(comPortCommand(command, value));
    const until = Date.now() + PYSERIAL_TIMEOUT_MS;
    for (;;) {
      const answer = this.answers.slice(before).find((each) => each[0] === command + 100);
      if (answer !== undefined) return answer.slice(1);
      if (Date.now() > until) throw new Error(`no answer to RFC2217 command ${command} within 3 s`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async setBaud(rate: number): Promise<number> {
    const answer = await this.request(SET_BAUDRATE, baudBytes(rate));
    return readBaud(answer);
  }

  write(text: string): void {
    this.socket.write(Buffer.from(text, "latin1"));
  }

  close(): void {
    this.socket.destroy();
  }
}

export function baudBytes(rate: number): number[] {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(rate);
  return [...bytes];
}

function readBaud(value: readonly number[]): number {
  return Buffer.from(value).readUInt32BE(0);
}
