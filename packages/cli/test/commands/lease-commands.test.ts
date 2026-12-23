import { createHash } from "node:crypto";
import { updateBoardSettings } from "@boardyard/server/src/boards/settings.ts";
import {
  type Board,
  BoardListSchema,
  ErrorBodySchema,
  FlashResultSchema,
  getOperation,
  isDoneAnswer,
  LeaseSchema,
  PowerResultSchema,
  ResetResultSchema,
} from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { boardsTable, KEEPS_FIRMWARE } from "../../src/commands/boards.ts";
import { BANNER, by, jsonResponse, requestsTo, startFarm } from "../helpers.ts";
import { appFile, appImage, oversizedFile } from "../images.ts";

describe("by boards", () => {
  it("prints a table, and the board list with --json", async () => {
    const farm = await startFarm();
    await farm.lease("bob", { chip: "esp32c6" });
    await farm.lease("bob", { chip: "esp32" }, { label: "uart-tout" });
    const human = await by(farm, ["boards"]);
    const json = await by(farm, ["boards", "--json"]);
    expect(human.code).toBe(0);
    const lines = human.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^BOARD\s+CHIP\s+SLOT\s+INTERFACES\s+POWER\s+STATUS\s+QUEUE\s+TAGS\s+NOTE$/);
    expect(lines).toHaveLength(4);
    expect(human.stdout).toMatch(/esp32c6 v0\.2\s+1-2:4\s+uart\s+emulated\s+leased\s+0\s+-\s+held by bob until /);
    // A lease with a label shows it after the holder's name.
    expect(human.stdout).toMatch(/held by bob \(uart-tout\) until /);
    // A label stored before control characters were refused cannot break the table or reach the terminal.
    const [board] = BoardListSchema.parse(JSON.parse(json.stdout)).boards.filter((each) => each.holder?.label);
    const forged = { ...board, holder: { ...board?.holder, label: "x\nc3-ffffff free \u001b[31m\u202e" } } as Board;
    expect(boardsTable([forged]).trimEnd().split("\n")).toHaveLength(2);
    expect(boardsTable([forged])).toContain("held by bob (x?c3-ffffff free ?[31m?) until ");
    expect(BoardListSchema.parse(JSON.parse(json.stdout)).boards).toHaveLength(3);
    expect(human.stdout).not.toContain(KEEPS_FIRMWARE);
  });

  it("shows what a power cycle does on each board", async () => {
    const farm = await startFarm();
    const [board] = BoardListSchema.parse(JSON.parse((await by(farm, ["boards", "--json"])).stdout)).boards;
    if (!board) throw new Error("The farm has no boards.");
    const usb = board.interfaces.map((each) => ({ ...each, type: "usb-serial-jtag" as const }));
    const switched: Board = { ...board, interfaces: usb, capabilities: { ...board.capabilities, power_cycle: "real" } };
    const serial: Board = { ...board, capabilities: { ...board.capabilities, power_cycle: "none" } };
    expect(boardsTable([board])).toMatch(/\suart\s+emulated\s+free\s/);
    expect(boardsTable([switched])).toMatch(/\susb-serial-jtag\s+real\s+free\s/);
    expect(boardsTable([serial])).toMatch(/\suart\s+none\s+free\s/);
  });

  it("notes a board whose cleanup only resets it, and has the cleanup in --json", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("bob", { chip: "esp32c6" });
    const leased = lease.items[0]?.board.id ?? "";
    const [free, broken] = BoardListSchema.parse(
      JSON.parse((await by(farm, ["boards", "--json"])).stdout),
    ).boards.filter((each) => each.chip === "esp32");
    for (const id of [leased, free?.id ?? "", broken?.id ?? ""]) {
      updateBoardSettings(farm.server.engine, id, { cleanup: "reset" });
    }
    farm.server.engine.setBoardStatus(broken?.id ?? "", "error");

    const human = await by(farm, ["boards"]);
    expect(human.stdout).toMatch(new RegExp(`held by bob until \\S+; ${KEEPS_FIRMWARE}\n`));
    expect(human.stdout).toMatch(new RegExp(`^${free?.id}\\s.*\\s-\\s+${KEEPS_FIRMWARE}$`, "m"));
    // The reason loses its full stop before the note.
    expect(human.stdout).toMatch(new RegExp(`^${broken?.id}\\s.*out of the pool; ${KEEPS_FIRMWARE}$`, "m"));
    const boards = BoardListSchema.parse(JSON.parse((await by(farm, ["boards", "--json"])).stdout)).boards;
    expect(boards.map((each) => each.cleanup)).toEqual(["reset", "reset", "reset"]);
  });

  it("exits 2 for an unknown flag and for an unknown command", async () => {
    const farm = await startFarm();
    expect((await by(farm, ["boards", "--color"])).code).toBe(2);
    const unknown = await by(farm, ["frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("by: Unknown command: frobnicate.\n");
    const typo = await by(farm, ["flsh"]);
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain("by: Unknown command: flsh. Did you mean flash?\n");
  });
});

describe("the lease commands", () => {
  it("flash, reset, power and release a leased board", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });

    const flashed = await by(farm, ["flash", lease.id, appFile(), "--capture", "3s", "--json"]);
    expect(flashed.code).toBe(0);
    const flash = FlashResultSchema.parse(JSON.parse(flashed.stdout));
    expect(flash.written).toEqual([
      { offset: 0x10000, size: 4096, sha256: createHash("sha256").update(appImage()).digest("hex") },
    ]);

    const human = await by(farm, ["reset", lease.id, "--capture", "2s"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain(BANNER);
    expect(human.stdout).not.toContain("[reset");

    const bootloader = await by(farm, ["reset", lease.id, "--bootloader", "--json"]);
    expect(ResetResultSchema.parse(JSON.parse(bootloader.stdout))).toMatchObject({ mode: "bootloader", capture: null });

    const power = await by(farm, ["power", lease.id, "cycle", "--json"]);
    expect(power.code).toBe(0);
    expect(PowerResultSchema.parse(JSON.parse(power.stdout))).toMatchObject({ action: "cycle", emulated: true });
    expect(power.stderr).toContain("(emulated: the slot cannot cut power, so the board was reset through RTS)");

    const captured = await by(farm, ["power", lease.id, "cycle", "--capture", "2s", "--json"]);
    expect(captured.code).toBe(0);
    const cycled = PowerResultSchema.parse(JSON.parse(captured.stdout));
    expect(cycled).toMatchObject({ action: "cycle", emulated: true, capture: { duration: 2 } });
    expect(cycled.capture?.from).toBe(cycled.logCursor);

    const released = await by(farm, ["release", lease.id, "--json"]);
    expect(released.code).toBe(0);
    expect(LeaseSchema.parse(JSON.parse(released.stdout)).ended?.reason).toBe("released");
    const again = await by(farm, ["release", lease.id, "--json"]);
    expect(again.code).toBe(0);
    expect(again.stderr).toContain(`Lease ${lease.id} was already released.`);
    expect(LeaseSchema.parse(JSON.parse(again.stdout)).id).toBe(lease.id);
  });

  it("notes the warning of a flash or reset, and keeps it in --json", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const flashed = await by(farm, ["flash", lease.id, appFile(), "--json"]);
    const flash = FlashResultSchema.parse(JSON.parse(flashed.stdout));
    expect(flash.warning).toBeNull();
    expect(flashed.stderr).not.toContain("Warning:");
    const reset = ResetResultSchema.parse(JSON.parse((await by(farm, ["reset", lease.id, "--json"])).stdout));
    expect(reset.warning).toBeNull();

    const warning = "The board's USB device /dev/ttyACM0 left after the reset and has not come back within 5 s.";
    const intercept = (request: { method: string; path: string }) => {
      if (request.method !== "POST") return undefined;
      if (request.path.endsWith("/flash")) return jsonResponse(200, { ...flash, warning });
      if (request.path.endsWith("/reset")) return jsonResponse(200, { ...reset, warning });
      return undefined;
    };
    const human = await by(farm, ["flash", lease.id, appFile()], { intercept });
    expect(human.code).toBe(0);
    expect(human.stderr).toContain(`verified.\nWarning: ${warning}\n`);
    const json = await by(farm, ["reset", lease.id, "--json"], { intercept });
    expect(json.stderr).toContain(`Warning: ${warning}\n`);
    expect(ResetResultSchema.parse(JSON.parse(json.stdout)).warning).toBe(warning);
  });

  it("flash writes --part files without IMAGE, and with a .bin IMAGE at its --offset", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const app = appFile();

    const parted = await by(farm, [
      "flash",
      lease.id,
      "--part",
      `0x10000=${app}`,
      "--part",
      `0x200000=${app}`,
      "--json",
    ]);
    expect(parted.code).toBe(0);
    expect(parted.stderr).toContain(`Flashing ${app} at 0x10000, ${app} at 0x200000 onto lease ${lease.id}…`);
    expect(FlashResultSchema.parse(JSON.parse(parted.stdout)).written.map((region) => region.offset)).toEqual([
      0x10000, 0x200000,
    ]);

    const both = await by(farm, ["flash", lease.id, app, "--offset", "0x20000", "--part", `0x300000=${app}`, "--json"]);
    expect(both.code).toBe(0);
    expect(FlashResultSchema.parse(JSON.parse(both.stdout)).written.map((region) => region.offset)).toEqual([
      0x20000, 0x300000,
    ]);

    const none = await by(farm, ["flash", lease.id]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain(
      "by flash needs a lease ID and an image: a build directory, a .bin, or --part OFFSET=FILE.",
    );
    expect(none.requests).toEqual([]);
  });

  it("flash refuses an image over the server's limit before uploading it", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    const result = await by(farm, ["flash", lease.id, oversizedFile(), "--offset", "0x10000"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "by: The image is 16777217 bytes, more than the 16777216 bytes the server accepts.",
    );
    expect(result.stderr).toContain("hint: details.limit gives the limit in bytes; flash a smaller image.");
    expect(requestsTo(result, "POST", `/api/v1/leases/${lease.id}/flash`)).toEqual([]);
  });

  it("exits 5 when an already released lease is no longer in the lease list", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await by(farm, ["release", lease.id, "--json"], {
      intercept: (request) =>
        request.path.startsWith("/api/v1/leases?") ? jsonResponse(200, { leases: [] }) : undefined,
    });
    expect(result.code).toBe(5);
    const error = ErrorBodySchema.parse(JSON.parse(result.stdout)).error;
    expect(error).toMatchObject({ code: "lease_ended", details: { endReason: "released" } });
    // Not the registry's done answer, which a client would read as a successful release.
    expect(isDoneAnswer(getOperation("releaseLease"), error)).toBe(false);
  });

  it("exits 5 for an operation on a lease that ended", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("alice", { chip: "esp32" });
    await farm.api("DELETE", `/leases/${lease.id}`, "alice");
    const result = await by(farm, ["reset", lease.id]);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("(released)");
  });

  it("exits 1 for another token's lease and 2 for a malformed capture, one with power off or a timed switch", async () => {
    const farm = await startFarm();
    const lease = await farm.lease("bob", { chip: "esp32" });
    expect((await by(farm, ["power", lease.id, "off"])).code).toBe(1);
    const bad = await by(farm, ["reset", lease.id, "--app-baud", "921600", "--capture", "5s"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("--app-baud");
    expect(bad.requests).toEqual([]);
    const off = await by(farm, ["power", lease.id, "off", "--capture", "5s"]);
    expect(off.code).toBe(2);
    expect(off.stderr).toContain("by power off takes no --capture");
    expect(off.requests).toEqual([]);
    const after = await by(farm, ["power", lease.id, "cycle", "--capture", "15s", "--baud-switch-after", "1s"]);
    expect(after.code).toBe(2);
    expect(after.stderr).toContain("by power takes no --baud-switch-after");
    expect(after.requests).toEqual([]);
  });

  it("prints help without contacting the server", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["run", "--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Only the first round is a first boot");
    expect(result.requests).toEqual([]);
  });
});
