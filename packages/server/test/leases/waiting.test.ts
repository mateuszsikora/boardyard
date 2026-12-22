import type { Ticket } from "@boardyard/shared";
import { TicketSchema } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import type { LeaseRequestOutcome } from "../../src/leases/engine.ts";
import { LEASE_SETTINGS, LONG_LEASE_LIMIT_KEY } from "../../src/leases/settings.ts";
import { AGENT, flush, OTHER, OWNER, setup } from "./helpers.ts";

const PAIR = { items: [{ chip: "esp32c6" }, { chip: "esp32s3" }], idleTimeout: 1800 };

type Farm = Awaited<ReturnType<typeof setup>>;

function leaseOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "lease") throw new Error(`expected a lease, got a ${outcome.kind}`);
  return outcome.lease;
}

function ticketOf(outcome: LeaseRequestOutcome) {
  if (outcome.kind !== "ticket") throw new Error(`expected a ticket, got a ${outcome.kind}`);
  return outcome.ticket;
}

const lease = (t: Farm, chip: string) =>
  leaseOf(t.engine.requestLease(AGENT, { selector: { chip }, idleTimeout: 1800 }));

const long = (t: Farm, chips: string[]) => ({
  items: chips.map((chip) => ({ chip })),
  mode: "long" as const,
  until: new Date(t.clock.now().getTime() + 4 * 3_600_000).toISOString(),
});

/** Why the ticket cannot get each board it waits for, by board ID; null for one it can have. */
function reasons(ticket: Ticket) {
  expect(TicketSchema.parse(ticket)).toEqual(ticket);
  return Object.fromEntries(
    (ticket.waitingFor ?? []).map((each) => [each.boardId, each.unavailableReason?.code ?? null]),
  );
}

async function free(t: Farm, leaseId: string, boardId: string) {
  t.engine.releaseLease(AGENT, leaseId);
  t.cleanup.finish(boardId);
  await flush();
}

describe("what a ticket waits for", () => {
  it("lists the boards of every item, and nothing once it was granted", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "s3-000001", chip: "esp32s3" });
    t.addBoard({ id: "c3-000001", chip: "esp32c3" });
    const s3 = lease(t, "esp32s3");
    const ticket = ticketOf(t.engine.requestLease(OWNER, PAIR));
    expect(reasons(ticket)).toEqual({ "c6-000001": null, "s3-000001": "leased" });
    expect(ticket.unservedItems).toEqual([]);

    await free(t, s3.id, "s3-000001");
    expect(t.engine.getTicket(OWNER, ticket.id)).toMatchObject({ state: "granted", waitingFor: [], unservedItems: [] });
  });

  it("shows a board reserved for the ticket as free to it, and as reserved to another", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "s3-000001", chip: "esp32s3" });
    lease(t, "esp32s3");
    const starving = ticketOf(t.engine.requestLease(OWNER, PAIR));
    t.clock.advance(LEASE_SETTINGS.starvationTimeout.default * 1000);
    expect(t.engine.getTicket(OWNER, starving.id).state).toBe("starving");
    expect(reasons(t.engine.getTicket(OWNER, starving.id))).toEqual({ "c6-000001": null, "s3-000001": "leased" });

    const other = ticketOf(t.engine.requestLease(OTHER, { selector: { chip: "esp32c6" } }));
    expect(reasons(other)).toEqual({ "c6-000001": "reserved" });
  });

  it("names the cap on long leases for a free board it keeps from a long ticket, not from a normal one", async () => {
    const t = await setup();
    t.repo.setSetting(LONG_LEASE_LIMIT_KEY, 1, t.clock.now());
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const first = lease(t, "esp32c6");
    const second = lease(t, "esp32c6");
    ticketOf(t.engine.requestLease(OWNER, long(t, ["esp32c6"])));
    const capped = ticketOf(t.engine.requestLease(OWNER, long(t, ["esp32c6"])));
    expect(reasons(capped)).toEqual({ "c6-000001": "leased", "c6-000002": "leased" });

    await free(t, first.id, "c6-000001");
    await free(t, second.id, "c6-000002");
    const waiting = t.engine.getTicket(OWNER, capped.id);
    expect(waiting.position).toBe(1);
    expect(reasons(waiting)).toEqual({ "c6-000001": "leased", "c6-000002": "long_lease_limit" });
    expect(t.engine.requestLease(OTHER, { selector: { chip: "esp32c6" } }).kind).toBe("lease");
  });

  it("names the cap when it leaves the boards that the items need together too few", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    const held = lease(t, "esp32c6");
    const ticket = ticketOf(t.engine.requestLease(OWNER, long(t, ["esp32c6", "esp32c6"])));
    expect(reasons(ticket)).toEqual({ "c6-000001": "leased", "c6-000002": null });
    t.repo.setSetting(LONG_LEASE_LIMIT_KEY, 1, t.clock.now());
    await free(t, held.id, "c6-000001");
    expect(reasons(t.engine.getTicket(OWNER, ticket.id))).toEqual({
      "c6-000001": "long_lease_limit",
      "c6-000002": "long_lease_limit",
    });
  });

  it("names the item whose only board was unplugged, also when the items match one board between them", async () => {
    const t = await setup();
    t.addBoard({ id: "c6-000001" });
    t.addBoard({ id: "c6-000002" });
    t.addBoard({ id: "s3-000001", chip: "esp32s3" });
    lease(t, "esp32s3");
    lease(t, "esp32c6");
    const pair = ticketOf(t.engine.requestLease(OWNER, PAIR));
    const twins = ticketOf(t.engine.requestLease(OWNER, { items: [{ chip: "esp32c6" }, { chip: "esp32c6" }] }));
    expect(twins.unservedItems).toEqual([]);

    t.engine.setBoardStatus("s3-000001", "offline");
    t.engine.setBoardStatus("c6-000002", "offline");
    const waiting = t.engine.getTicket(OWNER, pair.id);
    expect(reasons(waiting)).toEqual({ "c6-000001": "leased" });
    expect(waiting.unservedItems).toEqual([1]);
    expect(t.engine.getTicket(OWNER, twins.id).unservedItems).toEqual([1]);
  });
});
