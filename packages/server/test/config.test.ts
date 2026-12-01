import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_IDLE_FIRMWARE_DIR, loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  it("needs no variable at all: /data, port 80 on every interface, open mode off", () => {
    expect(loadConfig({})).toEqual({
      dataDir: "/data",
      host: "0.0.0.0",
      port: 80,
      insecureOpen: false,
      adminSocket: "/data/admin.sock",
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
        BOARDYARD_INSECURE_OPEN: "1",
        BOARDYARD_IDLE_FIRMWARE_DIR: "/opt/idle",
        BOARDYARD_TIMESYNC_DIR: "/host/timesync",
      }),
    ).toEqual({
      dataDir: "/srv/farm",
      host: "127.0.0.1",
      port: 8080,
      insecureOpen: true,
      adminSocket: "/srv/farm/admin.sock",
      idleFirmwareDir: "/opt/idle",
      timesyncDir: "/host/timesync",
    });
    expect(loadConfig({ BOARDYARD_PORT: "", BOARDYARD_INSECURE_OPEN: "" })).toMatchObject({
      port: 80,
      insecureOpen: false,
    });
  });

  it("refuses a port that is not a number from 0 to 65535", () => {
    for (const port of ["http", "-1", "65536", "80.5", " 80"]) {
      expect(() => loadConfig({ BOARDYARD_PORT: port }), port).toThrow(
        new ConfigError(`BOARDYARD_PORT must be a TCP port number from 0 to 65535; got "${port}".`),
      );
    }
  });

  it("accepts only 1 for BOARDYARD_INSECURE_OPEN, so 0 or false never opens the server", () => {
    for (const value of ["0", "true", "yes"]) {
      expect(() => loadConfig({ BOARDYARD_INSECURE_OPEN: value }), value).toThrow(
        `BOARDYARD_INSECURE_OPEN must be 1 or unset; got "${value}".`,
      );
    }
  });
});
