import type { InterfaceType } from "@boardyard/shared";
import type { LineState, PurgeDirection } from "../serial/transport.ts";

/** The byte and control surface shared by physical ports and virtual providers. */
export interface SerialEndpoint {
  readonly baud: number;
  readonly device: { interfaceType: InterfaceType };
  write(bytes: Uint8Array, onDispatch?: (bytes: Uint8Array) => void): boolean;
  /** With `tty: false`, a transmit purge only cancels queued writes and the tty is left alone. */
  purge(direction: PurgeDirection, tty?: boolean): Promise<boolean>;
  setBaud(rate: number): boolean;
  setLines(lines: LineState, physical?: boolean): boolean;
  rememberLines(lines: LineState): boolean;
  subscribe(listener: (bytes: Uint8Array) => void): () => void;
}
