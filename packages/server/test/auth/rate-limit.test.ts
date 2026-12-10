import { describe, expect, it } from "vitest";
import { LoginLimiter, limitKey, WindowLimiter } from "../../src/auth/rate-limit.ts";
import { FakeClock } from "../../src/clock.ts";

describe("the sign-in limit", () => {
  it("counts an IPv4 address as it is and an IPv6 address by its /64", () => {
    expect(limitKey("192.168.1.7")).toBe("192.168.1.7");
    expect(limitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(limitKey("2001:DB8:0001:0002::1")).toBe("2001:db8:1:2::/64");
    expect(limitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(limitKey("::1")).toBe("0:0:0:0::/64");
    expect(limitKey("fe80::1:2:3:4")).toBe("fe80:0:0:0::/64");
    expect(limitKey("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
    expect(limitKey("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(limitKey("::FFFF:192.0.2.2")).toBe("192.0.2.2");
    expect(limitKey(null)).toBe("unknown");
    expect(limitKey("garbage")).toBe("unknown");
  });

  it("refuses a sixth attempt from another address of the same IPv6 /64, and frees slots after the window", () => {
    const clock = new FakeClock();
    const limiter = new LoginLimiter(clock, { failureDelayMs: 0 });
    for (let i = 1; i <= 5; i++) void limiter.begin(`2001:db8:1:2::${i}`).failed();
    expect(() => limiter.begin("2001:db8:1:2:ffff::99")).toThrow(
      expect.objectContaining({ code: "rate_limited", message: expect.stringContaining("2001:db8:1:2::/64") }),
    );
    expect(() => limiter.begin("2001:db8:1:3::1")).not.toThrow();
    clock.advance(60_000);
    expect(() => limiter.begin("2001:db8:1:2::1")).not.toThrow();
  });
});

describe("the window limit", () => {
  it("counts every use of an address in the window, delays nothing, and frees uses as the window moves", () => {
    const clock = new FakeClock();
    const limiter = new WindowLimiter(clock, { limit: 3, windowMs: 60_000, what: "tries" });
    for (let i = 0; i < 3; i++) limiter.take("192.168.1.7");
    expect(() => limiter.take("192.168.1.7")).toThrow(
      expect.objectContaining({
        code: "rate_limited",
        message: "Too many tries from 192.168.1.7; try again in 60 s.",
        details: { retryAfter: 60 },
      }),
    );
    expect(() => limiter.take("192.168.1.8")).not.toThrow();
    clock.advance(60_000);
    expect(() => limiter.take("192.168.1.7")).not.toThrow();
  });
});
