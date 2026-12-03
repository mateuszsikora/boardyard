import { describe, expect, it } from "vitest";
import { type Principal, TOKEN_SCOPES } from "../../src/auth/principal.ts";
import { AUTH_ENDED_CLOSE, WsRegistry } from "../../src/auth/ws-registry.ts";
import { FakeClock } from "../../src/clock.ts";

const principal = (id: string): Principal => ({
  kind: "token",
  owner: { kind: "token", name: id },
  scopes: TOKEN_SCOPES,
  credential: { kind: "token", id },
});

function socket() {
  const closes: { code: number; reason: string }[] = [];
  return { closes, close: (code: number, reason: string) => closes.push({ code, reason }) };
}

describe("WsRegistry", () => {
  it("closes at once a socket tracked after its credential ended, once started with a check", () => {
    const registry = new WsRegistry();
    const early = socket();
    registry.track(principal("gone"), early);
    // Before start there is no check: the sweep or close() ends it.
    expect(early.closes).toEqual([]);
    registry.start(
      new FakeClock(),
      (credential) => credential.id !== "gone",
      () => {},
    );
    const late = socket();
    registry.track(principal("gone"), late);
    expect(late.closes).toEqual([{ code: AUTH_ENDED_CLOSE.code, reason: AUTH_ENDED_CLOSE.reason }]);
    expect(registry.count({ kind: "token", id: "gone" })).toBe(0);
    const kept = socket();
    registry.track(principal("valid"), kept);
    expect(kept.closes).toEqual([]);
    expect(registry.count({ kind: "token", id: "valid" })).toBe(1);
    registry.stop();
  });
});
