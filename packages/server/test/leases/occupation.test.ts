import { ERRORS } from "@boardyard/shared";
import { expect, it } from "vitest";
import { busyError, type OccupationKind } from "../../src/leases/occupation.ts";

const PER_LEASE = "and a lease runs one operation at a time.";

it("names the operation and its board, with the hint to run them one after another", () => {
  const messages: [OccupationKind, string][] = [
    ["flash", `A flash of c6-a1b2c3 is running, ${PER_LEASE}`],
    ["reset", `A reset of c6-a1b2c3 is running, ${PER_LEASE}`],
    ["power", `A power action on c6-a1b2c3 is running, ${PER_LEASE}`],
    ["power_capture", `The capture of a power action on c6-a1b2c3 is still recording, ${PER_LEASE}`],
  ];
  for (const [kind, message] of messages) {
    expect(busyError({ kind, boardId: "c6-a1b2c3" })).toMatchObject({
      code: "board_busy_operation",
      retryable: true,
      message,
      hint: ERRORS.board_busy_operation.hint,
    });
  }
});

it("names no board for a flash whose upload has not named it yet, and nothing for an unknown occupation", () => {
  expect(busyError({ kind: "flash", boardId: null }).message).toBe(`Another flash is running, ${PER_LEASE}`);
  expect(busyError(null).message).toBe(ERRORS.board_busy_operation.message);
});

it("says what to wait for when the tunnel resets the board or its USB device is away", () => {
  expect(busyError({ kind: "tunnel_reset", boardId: "c6-a1b2c3" })).toMatchObject({
    message: "A reset of c6-a1b2c3 through its tunnel is running, and a board runs one operation at a time.",
    hint: "Try again when the tool connected to the board's tunnel has reset it.",
  });
  expect(busyError({ kind: "away", boardId: "c6-a1b2c3" })).toMatchObject({
    message:
      "The USB device of c6-a1b2c3 has left and not come back yet, and no operation of the lease starts until it does.",
    hint: "Try again in 10 seconds; a board still away by then counts as unplugged, which ends every lease but an owner's hold.",
  });
});
