// The 1200 baud touch (plan U7): how the esp driver restarts into the ROM's download mode a board whose firmware
// brings its own USB stack and ignores esptool's reset (Arduino-ESP32 with TinyUSB). The port is opened at 1200
// baud, DTR and RTS are dropped, and the port is closed; firmware that supports the touch
// restarts into download mode, and the device leaves the bus and comes back as the chip's own USB interface.
// Documented in docs/features/boards-technical.md.

import { autoDetect } from "@serialport/bindings-cpp";

/** Touches the port at `port` (a tty). Rejects when the port cannot be opened. */
export type Touch = (port: string) => Promise<void>;

/** The baud rate of the touch: what the Arduino cores take as "restart into download mode". */
export const TOUCH_BAUD = 1200;

/** What the touch needs of a serial binding: `@serialport/bindings-cpp`'s, or a stand-in in tests. */
export type TouchBinding = {
  open(options: { path: string; baudRate: number; hupcl: boolean }): Promise<{
    set(flags: { dtr: boolean; rts: boolean }): Promise<void>;
    close(): Promise<void>;
  }>;
};

/**
 * The touch through `binding`: opens the port at 1200 baud without a hang-up on close, drops DTR and RTS, and closes
 * it. Rejects only when the port cannot be opened: firmware that takes the touch may restart as soon as the port is
 * open at 1200 baud, and the device it leaves fails the lines and the close (`Broken pipe`), which is the touch
 * working.
 */
export function touchThrough(binding: TouchBinding): Touch {
  return async (port) => {
    const opened = await binding.open({ path: port, baudRate: TOUCH_BAUD, hupcl: false });
    await opened.set({ dtr: false, rts: false }).catch(() => {});
    await opened.close().catch(() => {});
  };
}

/** The touch on `@serialport/bindings-cpp`. */
export const touch1200: Touch = (port) => touchThrough(autoDetect())(port);
