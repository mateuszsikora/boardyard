// `waitForHeartbeat` with a command, against a console the test drives line by line on `FakeClock`: a command the
// firmware never answered is sent again at the next heartbeat (#86), and one it is still answering is not.

import { expect, it } from "vitest";
import { COMMAND_ANSWER_MS, waitForHeartbeat } from "../../src/cleanup/idle-console.ts";
import { FakeClock } from "../../src/clock.ts";
import type { TransportHandlers } from "../../src/serial/transport.ts";
import { flush } from "../leases/helpers.ts";

const line = (identify: "on" | "off") =>
  `BOARDYARD-IDLE v1 chip=esp32s3 mac=7c:df:a1:00:00:86 uptime=1 flash=ok sector=1 psram=none identify=${identify}\r\n`;

/** A console the test drives; `onWrite` runs inside `write`, before its promise settles. */
function console(onWrite?: (say: (text: string) => void) => void) {
  const commands: string[] = [];
  let handlers: TransportHandlers | undefined;
  const open = async (given: TransportHandlers) => {
    handlers = given;
    return {
      path: "console",
      write: async (data: Uint8Array) => {
        commands.push(new TextDecoder().decode(data).trim());
        onWrite?.(say);
      },
      purge: async () => {},
      setBaud: async () => {},
      setLines: async () => {},
      close: async () => given.closed(null),
    };
  };
  const say = (text: string) => handlers?.data(new TextEncoder().encode(text));
  return { commands, open, say };
}

it("sends the command again when a heartbeat comes without its answer, as after a restart on open", async () => {
  const clock = new FakeClock();
  const board = console();
  const wait = waitForHeartbeat({
    open: board.open,
    clock,
    command: "identify on 30 led=auto",
    match: (heartbeat) => heartbeat.identify === "on",
  });
  await flush();
  expect(board.commands).toEqual(["identify on 30 led=auto"]);
  // The chip was restarting: the ROM took the command, and the firmware's first heartbeat comes later.
  clock.advance(COMMAND_ANSWER_MS + 400);
  board.say(`ESP-ROM:esp32s3-20210327\r\n${line("off")}`);
  await flush();
  expect(board.commands).toEqual(["identify on 30 led=auto", "identify on 30 led=auto"]);
  board.say(`OK\r\n${line("on")}`);
  await expect(wait).resolves.toMatchObject({ identify: "on" });
});

it("does not send the command again for a heartbeat that was on its way before the command arrived", async () => {
  const clock = new FakeClock();
  const board = console();
  const wait = waitForHeartbeat({
    open: board.open,
    clock,
    command: "identify off",
    match: (heartbeat) => heartbeat.identify === "off",
  });
  await flush();
  clock.advance(COMMAND_ANSWER_MS - 1);
  board.say(line("on"));
  await flush();
  board.say(`OK\r\n`);
  clock.advance(1_000);
  board.say(line("on"));
  board.say(line("off"));
  await expect(wait).resolves.toMatchObject({ identify: "off" });
  expect(board.commands).toEqual(["identify off"]);
});

it("counts an answer that comes before the write of the command has settled", async () => {
  const clock = new FakeClock();
  const board = console((say) => say("OK\r\n"));
  const wait = waitForHeartbeat({
    open: board.open,
    clock,
    command: "identify off",
    match: (heartbeat) => heartbeat.identify === "off",
  });
  await flush();
  clock.advance(COMMAND_ANSWER_MS + 400);
  board.say(line("on"));
  await flush();
  board.say(line("off"));
  await expect(wait).resolves.toMatchObject({ identify: "off" });
  expect(board.commands).toEqual(["identify off"]);
});
