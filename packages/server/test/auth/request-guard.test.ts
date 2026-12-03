import { describe, expect, it } from "vitest";
import {
  AllowedHosts,
  clientAddress,
  HOSTS_REBUILD_MS,
  hostnameOf,
  normalizeAddress,
  sameOrigin,
} from "../../src/auth/request-guard.ts";

describe("the request guard's helpers", () => {
  it("reads the host name of a Host header without port, brackets or trailing dot", () => {
    expect(hostnameOf("Boardyard.Local:80")).toBe("boardyard.local");
    expect(hostnameOf("boardyard.local.")).toBe("boardyard.local");
    expect(hostnameOf("[::1]:8080")).toBe("::1");
    expect(hostnameOf("192.168.1.5")).toBe("192.168.1.5");
    for (const bad of ["", "a b", "evil.example/x", "user@host", "host:notaport"])
      expect(hostnameOf(bad), bad).toBe(null);
  });

  it("compares an Origin with the Host by scheme-default port, refusing null and other schemes", () => {
    expect(sameOrigin("http://boardyard.local", "boardyard.local")).toBe(true);
    expect(sameOrigin("http://boardyard.local", "boardyard.local:80")).toBe(true);
    expect(sameOrigin("https://boardyard.local", "boardyard.local")).toBe(true);
    expect(sameOrigin("http://boardyard.local:8080", "boardyard.local:8080")).toBe(true);
    expect(sameOrigin("http://boardyard.local:8080", "boardyard.local")).toBe(false);
    expect(sameOrigin("http://evil.example", "boardyard.local")).toBe(false);
    expect(sameOrigin("null", "boardyard.local")).toBe(false);
    expect(sameOrigin("file://", "boardyard.local")).toBe(false);
    expect(sameOrigin(undefined, "boardyard.local")).toBe(false);
  });

  it("takes the client address from the socket, and from X-Forwarded-For only behind a trusted proxy", () => {
    const trusted = new Set(["10.0.0.2"]);
    expect(normalizeAddress("::ffff:192.168.1.7")).toBe("192.168.1.7");
    expect(clientAddress("192.168.1.7", "203.0.113.9", trusted)).toBe("192.168.1.7");
    expect(clientAddress("10.0.0.2", "203.0.113.9", trusted)).toBe("203.0.113.9");
    // A client can prepend anything; the rightmost address the trusted proxy did not add is the client.
    expect(clientAddress("10.0.0.2", "1.2.3.4, 203.0.113.9", trusted)).toBe("203.0.113.9");
    expect(clientAddress("10.0.0.2", "203.0.113.9, 10.0.0.2", trusted)).toBe("203.0.113.9");
    expect(clientAddress("10.0.0.2", "garbage", trusted)).toBe("10.0.0.2");
    expect(clientAddress("10.0.0.2", undefined, trusted)).toBe("10.0.0.2");
  });

  it("allows the farm's own names and rebuilds the list for a new address at most once a second", () => {
    let addresses = ["192.168.1.5"];
    let now = 0;
    const hosts = new AllowedHosts({
      hostname: () => "farm-pi",
      addresses: () => addresses,
      extraHosts: ["boardyard.lan"],
      now: () => now,
    });
    for (const name of [
      "farm-pi",
      "farm-pi.local",
      "boardyard.local",
      "localhost",
      "127.0.0.1",
      "::1",
      "192.168.1.5",
    ]) {
      expect(hosts.allows(name), name).toBe(true);
    }
    expect(hosts.allows("boardyard.lan")).toBe(true);
    expect(hosts.allows("evil.example")).toBe(false);
    addresses = ["192.168.1.5", "10.1.1.1"];
    now += HOSTS_REBUILD_MS - 1;
    expect(hosts.allows("10.1.1.1")).toBe(false);
    now += 1;
    expect(hosts.allows("10.1.1.1")).toBe(true);
  });
});
