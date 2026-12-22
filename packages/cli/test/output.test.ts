import { BoardyardError, type WaitingFor } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { describeError, describeWaiting } from "../src/output.ts";

describe("describeError", () => {
  it("prints the details that the hint points at", () => {
    const error = new BoardyardError("capability_missing", { details: { capability: "power" } });
    expect(describeError(error)).toBe(
      'by: The board cannot do this.\ndetails: {"capability":"power"}\n' +
        "hint: Check the board's capabilities first; details.capability names the missing one.\n",
    );
  });

  it("leaves out details the hint does not mention", () => {
    const error = new BoardyardError("invalid_request", { message: "Bad.", details: { target: "json", issues: [] } });
    expect(describeError(error)).toBe("by: Bad.\nhint: Fix what the message names and send the request again.\n");
  });

  it("points at by leases and list_my_leases for an unknown ID", () => {
    const text = describeError(new BoardyardError("not_found", { message: "No lease bogus." }));
    expect(text).toContain("by leases (the MCP tool list_my_leases)");
    expect(text).not.toContain("/api/v1");
  });
});

describe("describeWaiting", () => {
  type Code = NonNullable<WaitingFor["unavailableReason"]>["code"];
  const board = (n: number, code: Code | null): WaitingFor => ({
    boardId: `c6-00000${n}`,
    status: code === "leased" || code === "cleaning" || code === "probing" ? code : "free",
    unavailableReason: code === null ? null : { code, message: "" },
  });
  const describeBoards = (...waitingFor: WaitingFor[]) =>
    describeWaiting({ items: [{ chip: "esp32c6" }], waitingFor, unservedItems: [] });

  it("tells a board in cleanup from one that is leased, and names a free one", () => {
    expect(describeBoards(board(1, "cleaning"))).toBe("c6-000001 is being cleaned after a lease.");
    expect(describeBoards(board(1, "leased"), board(2, null))).toBe("c6-000001 is leased; c6-000002 is free.");
  });

  it("names the limit on long leases, and a check that is no identification", () => {
    expect(describeBoards(board(1, "long_lease_limit"), board(2, "probing"))).toBe(
      "c6-000001 is held back by the farm's limit on long leases; c6-000002 is being checked by the farm.",
    );
  });

  it("counts the states of more than three boards, the same whichever board is in which", () => {
    const text = "4 boards match: 2 leased, 1 being cleaned after a lease, 1 free.";
    expect(describeBoards(board(1, "leased"), board(2, "leased"), board(3, "cleaning"), board(4, null))).toBe(text);
    expect(describeBoards(board(1, null), board(2, "cleaning"), board(3, "leased"), board(4, "leased"))).toBe(text);
  });

  it("names the items no board is left for", () => {
    const items = [{ chip: "esp32c6" }, { chip: "esp32s3", tags: ["psram"] }];
    expect(describeWaiting({ items, waitingFor: [board(1, null)], unservedItems: [1] })).toBe(
      "c6-000001 is free. No board is left for chip=esp32s3,tag=psram; the request ends soon unless one comes back.",
    );
    expect(describeWaiting({ items: [{ boardId: "c6-000001" }], waitingFor: [], unservedItems: [0] })).toBe(
      "No board is left for board=c6-000001; the request ends soon unless one comes back.",
    );
  });

  it("says nothing when the server does not", () => {
    expect(describeWaiting({ items: [{ chip: "esp32c6" }] })).toBe("");
  });
});
