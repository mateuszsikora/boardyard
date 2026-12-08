import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { checkKind, PROBE_CHECK_INTERVAL_MS } from "../../src/cleanup/healthcheck.ts";
import { waitForHeartbeat } from "../../src/cleanup/idle-console.ts";
import { FakeClock } from "../../src/clock.ts";
import { board, boardSettings } from "../../src/db/schema.ts";
import type { FlashImage } from "../../src/drivers/contract.ts";
import type { TransportHandlers } from "../../src/serial/transport.ts";
import { flush } from "../leases/helpers.ts";
import { cleanupFarm, fakeImages, pathOf } from "./helpers.ts";

const HARDWARE = {
  description: "ESP32-C6FH4 (QFN32) (revision v0.2)",
  model: "ESP32-C6FH4",
  package: "QFN32",
  revision: "v0.2",
  features: ["Wi-Fi 6"],
  crystal: "40MHz",
  usbMode: "USB-Serial/JTAG",
  mac: null,
  eui64: null,
  flash: { manufacturer: "46", device: "4016", size: 4 * 1024 * 1024, type: null, voltage: null },
  esptool: "5.7.0",
};

describe("the healthcheck of free boards", () => {
  it("listens to the heartbeat of a free board without touching it", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000101" });
    await farm.healthcheck.check(id);
    expect(farm.consoles.opens).toBe(1);
    expect(farm.driver.calls).toEqual([]);
    expect(farm.boardRow(id).status).toBe("free");
  });

  it("gives a free board whose heartbeat stopped one idle re-flash, which brings it back", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000102" });
    farm.consoles.set(id, mac, { alive: false });
    const flash = farm.driver.flash.bind(farm.driver);
    farm.driver.flash = async (target, image: FlashImage, call) => {
      await flash(target, image, call);
      farm.consoles.set(id, mac, { alive: true });
    };
    await farm.drive(farm.healthcheck.check(id));
    expect(farm.ops()).toEqual(["flash"]);
    expect(farm.boardRow(id).status).toBe("free");
    expect(farm.health(id).failures).toEqual({ healthcheck_heartbeat: 1 });
  });

  it("sets error when the re-flash brings no heartbeat either", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000103" });
    farm.consoles.set(id, mac, { alive: false });
    await farm.drive(farm.healthcheck.check(id));
    expect(farm.ops()).toEqual(["flash"]);
    expect(farm.boardRow(id)).toMatchObject({ status: "error", statusDetail: "no_heartbeat" });
  });

  it("probes a board without idle firmware every 10 min, and sets error after a failed reset and probe", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000104" });
    farm.repo.db.update(boardSettings).set({ cleanup: "reset" }).where(eq(boardSettings.boardId, id)).run();
    await farm.healthcheck.check(id);
    await farm.healthcheck.check(id);
    expect(farm.ops()).toEqual(["probe"]);
    farm.clock.advance(PROBE_CHECK_INTERVAL_MS);
    farm.driver.answer(pathOf(id), { fail: "no answer" });
    await farm.healthcheck.check(id);
    expect(farm.ops()).toEqual(["probe", "probe", "reset", "probe"]);
    expect(farm.boardRow(id)).toMatchObject({ status: "error", statusDetail: "healthcheck_failed" });
    void mac;
  });

  it("stores the hardware its probe reads, and not that of another board found in the slot", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000105", chipAnswer: { hardware: HARDWARE } });
    farm.repo.db.update(boardSettings).set({ cleanup: "reset" }).where(eq(boardSettings.boardId, id)).run();
    expect(farm.boardRow(id)?.hardware).toBeNull();
    await farm.healthcheck.check(id);
    expect(farm.boardRow(id)?.hardware).toEqual({ ...HARDWARE, probedAt: farm.clock.now().toISOString() });

    farm.clock.advance(PROBE_CHECK_INTERVAL_MS);
    farm.driver.answer(pathOf(id), {
      chip: "esp32c6",
      mac: "7c:df:a1:ff:ff:ff",
      hardware: { ...HARDWARE, revision: "v9.9" },
    });
    await farm.healthcheck.check(id);
    expect(farm.boardRow(id)?.hardware?.revision).toBe("v0.2");
  });

  it("stops listening when the board is leased", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000105" });
    farm.consoles.set(id, mac, { alive: false });
    const check = farm.healthcheck.check(id);
    await flush();
    farm.lease(id);
    await check;
    await farm.settle();
    expect(farm.driver.calls).toEqual([]);
    expect(farm.boardRow(id).status).toBe("leased");
  });

  it("checks nothing on generic-serial and simulated boards", () => {
    const images = fakeImages();
    expect(checkKind({ family: "generic-serial", chip: null, cleanup: "full" }, images)).toBeNull();
    expect(checkKind({ family: "sim", chip: "esp32c6", cleanup: "full" }, images)).toBeNull();
    expect(checkKind({ family: "esp", chip: "esp32c6", cleanup: "full" }, images)).toBe("heartbeat");
    expect(checkKind({ family: "esp", chip: "esp32c6", cleanup: "reset" }, images)).toBe("probe");
    expect(checkKind({ family: "esp", chip: "esp32h2", cleanup: "full" }, images)).toBe("probe");
  });
});

describe("identify", () => {
  it("sends identify with the seconds and the LED setting, and answers the state the heartbeat reports", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-a1b2c3" });
    farm.repo.db.update(boardSettings).set({ led: "gpio:8" }).where(eq(boardSettings.boardId, id)).run();
    expect(await farm.actions.identify(id, { on: true, seconds: 30 })).toEqual({
      boardId: id,
      identify: "on",
      led: "gpio:8",
      slot: "1-2:1",
    });
    expect(await farm.actions.identify(id, { on: false })).toMatchObject({ identify: "off" });
    expect(farm.consoles.commands.map((c) => c.line)).toEqual(["identify on 30 led=gpio:8", "identify off"]);
  });

  it("leaves a blinking board's heartbeat check until the blink ends, or until identify off", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-a1b2c4" });
    await farm.actions.identify(id, { on: true, seconds: 30 });
    const opens = farm.consoles.opens;
    await farm.healthcheck.check(id);
    expect(farm.consoles.opens).toBe(opens);
    farm.clock.advance(30_000);
    await farm.drive(farm.healthcheck.check(id));
    expect(farm.consoles.opens).toBe(opens + 1);

    await farm.actions.identify(id, { on: true });
    farm.clock.advance(59_000);
    await farm.healthcheck.check(id);
    expect(farm.consoles.opens).toBe(opens + 2);
    await farm.actions.identify(id, { on: false });
    await farm.drive(farm.healthcheck.check(id));
    expect(farm.consoles.opens).toBe(opens + 4);

    // A cleanup flashes the board, which ends its blink.
    await farm.actions.identify(id, { on: true, seconds: 600 });
    const cleaned = farm.actions.clean(id, "full");
    await farm.settle();
    expect((await cleaned).outcome).toEqual({ status: "free" });
    const afterCleanup = farm.consoles.opens;
    await farm.drive(farm.healthcheck.check(id));
    expect(farm.consoles.opens).toBe(afterCleanup + 1);
  });

  it("does not remember the blink of a board leased as identify returns", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-a1b2c5" });
    const withConsole = farm.healthcheck.withConsole.bind(farm.healthcheck);
    farm.healthcheck.withConsole = async (boardId, use) => {
      const result = await withConsole(boardId, use);
      farm.lease(id);
      return result;
    };
    await farm.actions.identify(id, { on: true, seconds: 600 });
    // Free again without a cleanup, so only the identify could have kept the check away.
    farm.repo.db.update(board).set({ status: "free" }).where(eq(board.id, id)).run();
    const opens = farm.consoles.opens;
    await farm.drive(farm.healthcheck.check(id));
    expect(farm.consoles.opens).toBe(opens + 1);
  });

  it("refuses a leased board and names its slot as the fallback", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000106" });
    farm.lease(id);
    const refused = farm.actions.identify(id, { on: true });
    await expect(refused).rejects.toMatchObject({
      code: "board_unavailable",
      message: `Board ${id} cannot blink: it is leased, and only a free board blinks.`,
      hint: "It is in slot 1-2:1 (hub 1-2, port 1); unplug the board you suspect there and check that this board goes offline.",
    });
    expect(farm.consoles.commands).toEqual([]);
  });

  it("refuses a board with led=none and one without idle firmware", async () => {
    const farm = await cleanupFarm();
    const { id } = farm.addEsp({ id: "c6-000107" });
    farm.repo.db.update(boardSettings).set({ led: "none" }).where(eq(boardSettings.boardId, id)).run();
    await expect(farm.actions.identify(id, { on: true })).rejects.toThrow(/its LED setting is none/);
    farm.repo.db
      .update(boardSettings)
      .set({ led: "auto", cleanup: "reset" })
      .where(eq(boardSettings.boardId, id))
      .run();
    await expect(farm.actions.identify(id, { on: true })).rejects.toThrow(/does not run the idle firmware/);
  });

  it("reports the firmware's refusal, and a board that sends no heartbeat", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000108" });
    // The firmware refuses led=none itself too; the server never sends it, so force the console's answer.
    farm.repo.db.update(boardSettings).set({ led: "gpio:8 led=none" }).where(eq(boardSettings.boardId, id)).run();
    await expect(farm.actions.identify(id, { on: true })).rejects.toMatchObject({
      code: "operation_failed",
      message: "The idle firmware refused: led=none: this board has no LED to blink",
    });
    farm.repo.db.update(boardSettings).set({ led: "auto" }).where(eq(boardSettings.boardId, id)).run();
    farm.consoles.set(id, mac, { alive: false });
    const silent = farm.actions.identify(id, { on: true });
    const outcome = expect(silent).rejects.toMatchObject({ code: "operation_failed" });
    await flush();
    farm.clock.advance(5_000);
    await outcome;
  });
});

describe("one user of a board's port at a time", () => {
  it("an owner request stops a running heartbeat check and waits for the port before its first step", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000201" });
    farm.consoles.set(id, mac, { alive: false });
    const check = farm.healthcheck.check(id);
    await flush();
    expect(farm.consoles.openNow).toBe(1);
    const openAtFirstStep: number[] = [];
    const probe = farm.driver.probe.bind(farm.driver);
    farm.driver.probe = async (target, call) => {
      openAtFirstStep.push(farm.consoles.openNow);
      return probe(target, call);
    };
    farm.consoles.set(id, mac, { alive: true });
    const done = farm.actions.retry(id);
    await farm.drive(check);
    await farm.settle();
    expect((await done).outcome).toEqual({ status: "free" });
    expect(openAtFirstStep).toEqual([0]);
    // The check gave up without counting a missing heartbeat.
    expect(farm.health(id).failures).toEqual({});
  });

  it("a lease that starts during identify stops it, and the board is told to stop blinking", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000202" });
    farm.consoles.set(id, mac, { answers: false });
    const identify = farm.actions.identify(id, { on: true, seconds: 600 });
    const outcome = expect(identify).rejects.toThrow("the board was leased");
    await flush();
    farm.lease(id);
    await outcome;
    expect(farm.consoles.commands.map((c) => c.line)).toEqual(["identify on 600 led=auto", "identify off"]);
    expect(farm.consoles.openNow).toBe(0);
  });

  it("an identify that waited for the port refuses a board sent to cleanup meanwhile", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000204" });
    farm.consoles.set(id, mac, { answers: false });
    const first = farm.actions.identify(id, { on: true });
    const firstOutcome = expect(first).rejects.toThrow("the board is being cleaned");
    await flush();
    const second = farm.actions.identify(id, { on: true });
    const secondOutcome = expect(second).rejects.toMatchObject({
      message: `Board ${id} cannot blink: it is cleaning, and only a free board blinks.`,
      details: { status: "cleaning" },
    });
    const openAtFirstStep: number[] = [];
    const probe = farm.driver.probe.bind(farm.driver);
    farm.driver.probe = async (target, call) => {
      openAtFirstStep.push(farm.consoles.openNow);
      return probe(target, call);
    };
    farm.consoles.set(id, mac, { answers: true });
    const done = farm.actions.clean(id, "full");
    await farm.settle();
    await firstOutcome;
    await secondOutcome;
    expect((await done).outcome).toEqual({ status: "free" });
    expect(openAtFirstStep).toEqual([0]);
    expect(farm.consoles.commands.map((c) => c.line)).toEqual(["identify on led=auto", "identify off"]);
  });

  it("a lease that starts during a probe check stops it, and the leased board is never reset", async () => {
    const farm = await cleanupFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000203" });
    farm.repo.db.update(boardSettings).set({ cleanup: "reset" }).where(eq(boardSettings.boardId, id)).run();
    farm.driver.answer(pathOf(id), { hold: true });
    const check = farm.healthcheck.check(id);
    await flush();
    farm.lease(id);
    await check;
    expect(farm.ops()).toEqual(["probe"]);
    expect(farm.boardRow(id).status).toBe("leased");
    farm.driver.release(pathOf(id), { chip: "esp32c6", mac });
  });
});

describe("waitForHeartbeat", () => {
  it("opens the port again when it is not there yet", async () => {
    const clock = new FakeClock();
    let attempts = 0;
    const heartbeat = waitForHeartbeat({
      clock,
      open: async (handlers) => {
        attempts++;
        if (attempts < 3) throw new Error("ENOENT");
        setImmediate(() =>
          handlers.data(
            new TextEncoder().encode(
              "BOARDYARD-IDLE v1 chip=esp32 mac=24:0a:c4:00:00:01 uptime=1 flash=ok sector=0 psram=none identify=off\n",
            ),
          ),
        );
        return {
          path: "x",
          write: async () => {},
          purge: async () => {},
          setBaud: async () => {},
          setLines: async () => {},
          close: async () => handlers.closed(null),
        };
      },
    });
    for (let i = 0; i < 5; i++) {
      await flush();
      clock.advance(500);
    }
    expect(await heartbeat).toMatchObject({ chip: "esp32", flash: "ok" });
    expect(attempts).toBe(3);
  });
});

describe("the serial preview's console", () => {
  /** A farm whose consoles let the test print lines on the last one opened. */
  async function previewFarm() {
    const farm = await cleanupFarm();
    const opener = farm.consoles.opener.bind(farm.consoles);
    let handlers: TransportHandlers | undefined;
    farm.consoles.opener = (boardId) => async (given) => {
      handlers = given;
      return opener(boardId)(given);
    };
    const print = (text: string) => handlers?.data(new TextEncoder().encode(text));
    const watch = (id: string) => {
      const abort = new AbortController();
      let opened = false;
      let text = "";
      let ended = false;
      const done = farm.healthcheck
        .preview(
          id,
          {
            opened: () => {
              opened = true;
            },
            data: (chunk) => {
              text += new TextDecoder().decode(chunk);
            },
          },
          abort.signal,
        )
        .then(() => {
          ended = true;
        });
      return {
        abort,
        done,
        opened: () => opened,
        ended: () => ended,
        text: () => text,
      };
    };
    return { farm, print, watch };
  }

  const heartbeat = (mac: string) =>
    `BOARDYARD-IDLE v1 chip=esp32c6 mac=${mac} uptime=9 flash=ok sector=3 psram=none identify=off\r\n`;

  it("lets a heartbeat check read the heartbeat from the preview's bytes without opening the port again", async () => {
    const { farm, print, watch } = await previewFarm();
    const { id, mac } = farm.addEsp({ id: "c6-000201" });
    const preview = watch(id);
    await flush();
    expect(preview.opened()).toBe(true);
    expect(farm.consoles.opens).toBe(1);
    const check = farm.healthcheck.check(id);
    await flush();
    print(heartbeat(mac));
    await check;
    expect(farm.consoles.opens).toBe(1);
    expect(preview.ended()).toBe(false);
    expect(preview.text()).toContain("uptime=9");
    expect(farm.boardRow(id).status).toBe("free");
    preview.abort.abort();
    await preview.done;
    expect(farm.consoles.openNow).toBe(0);
  });

  it("re-flashes a board whose preview shows no heartbeat, which takes the port from the preview", async () => {
    const { farm, watch } = await previewFarm();
    const { id } = farm.addEsp({ id: "c6-000202" });
    const preview = watch(id);
    await flush();
    await farm.drive(farm.healthcheck.check(id));
    expect(farm.health(id).failures).toEqual({ healthcheck_heartbeat: 1 });
    expect(farm.ops()).toEqual(["flash"]);
    expect(preview.ended()).toBe(true);
  });

  it("gives the port up to identify and to a lease, and waits for a running check without stopping it", async () => {
    const { farm, watch } = await previewFarm();
    const { id } = farm.addEsp({ id: "c6-000203" });
    let preview = watch(id);
    await flush();
    expect(await farm.actions.identify(id, { on: false })).toMatchObject({ identify: "off" });
    expect(preview.ended()).toBe(true);
    expect(farm.healthcheck.isBlinking(id)).toBe(false);

    preview = watch(id);
    await flush();
    expect(preview.opened()).toBe(true);
    farm.lease(id);
    await preview.done;
    expect(farm.consoles.openNow).toBe(0);
    await farm.settle();

    const other = farm.addEsp({ id: "c6-000204" });
    const check = farm.healthcheck.check(other.id);
    const waiting = watch(other.id);
    await check;
    await flush();
    expect(waiting.opened()).toBe(true);
    expect(farm.health(other.id).failures).toEqual({});
    waiting.abort.abort();
    await waiting.done;
  });
});
