import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_IDLE_FIRMWARE_DIR, loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  it("needs no variable at all: /data, port 80 on every interface, no extra hosts or proxies", () => {
    expect(loadConfig({})).toEqual({
      dataDir: "/data",
      host: "0.0.0.0",
      port: 80,
      extraHosts: [],
      trustedProxies: [],
      adminSocket: "/data/admin.sock",
      authSecretFile: "/data/auth-secret",
      farmKeyFile: "/data/farm-key",
      idleFirmwareDir: DEFAULT_IDLE_FIRMWARE_DIR,
      timesyncDir: "/run/systemd/timesync",
    });
    expect(DEFAULT_IDLE_FIRMWARE_DIR.endsWith("/firmware/idle/dist")).toBe(true);
  });

  it("reads every variable, and treats an empty one as unset", () => {
    expect(
      loadConfig({
        BOARDYARD_DATA_DIR: "/srv/farm",
        BOARDYARD_HOST: "127.0.0.1",
        BOARDYARD_PORT: "8080",
        BOARDYARD_EXTRA_HOSTS: "Boardyard.LAN., farm , 10.0.0.9",
        BOARDYARD_TRUSTED_PROXY: "192.168.1.2,::1",
        BOARDYARD_IDLE_FIRMWARE_DIR: "/opt/idle",
        BOARDYARD_TIMESYNC_DIR: "/host/timesync",
      }),
    ).toEqual({
      dataDir: "/srv/farm",
      host: "127.0.0.1",
      port: 8080,
      extraHosts: ["boardyard.lan", "farm", "10.0.0.9"],
      trustedProxies: ["192.168.1.2", "::1"],
      adminSocket: "/srv/farm/admin.sock",
      authSecretFile: "/srv/farm/auth-secret",
      farmKeyFile: "/srv/farm/farm-key",
      idleFirmwareDir: "/opt/idle",
      timesyncDir: "/host/timesync",
    });
    expect(loadConfig({ BOARDYARD_PORT: "", BOARDYARD_EXTRA_HOSTS: "" })).toMatchObject({
      port: 80,
      extraHosts: [],
    });
  });

  it("refuses a port that is not a number from 0 to 65535", () => {
    for (const port of ["http", "-1", "65536", "80.5", " 80"]) {
      expect(() => loadConfig({ BOARDYARD_PORT: port }), port).toThrow(
        new ConfigError(`BOARDYARD_PORT must be a TCP port number from 0 to 65535; got "${port}".`),
      );
    }
  });

  it("refuses an extra host with a port or a scheme, and a trusted proxy that is not an IP address", () => {
    for (const value of ["boardyard.lan:8080", "http://boardyard.lan", "under_score"]) {
      expect(() => loadConfig({ BOARDYARD_EXTRA_HOSTS: value }), value).toThrow(
        `BOARDYARD_EXTRA_HOSTS must list host names or IP addresses without a port, separated by commas; got "${value}".`,
      );
    }
    expect(() => loadConfig({ BOARDYARD_TRUSTED_PROXY: "caddy" })).toThrow(
      'BOARDYARD_TRUSTED_PROXY must list IP addresses of reverse proxies, separated by commas; got "caddy".',
    );
  });

  it("no longer reads BOARDYARD_INSECURE_OPEN: open mode is gone", () => {
    expect(loadConfig({ BOARDYARD_INSECURE_OPEN: "1" })).toEqual(loadConfig({}));
  });
});
