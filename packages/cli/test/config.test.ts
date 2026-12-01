import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BoardyardError } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { CONFIG_PATH, resolveSettings, serverUrl } from "../src/config.ts";
import { by, startFarm, tempDir } from "./helpers.ts";

const posix = process.platform !== "win32";

/** A home directory whose config.toml holds `text` with `mode`. */
function home(text: string, mode = 0o600): string {
  const dir = tempDir("by-home-");
  const path = join(dir, CONFIG_PATH);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
  return dir;
}

const resolve = (input: { flags?: { server?: string; token?: string }; env?: Record<string, string>; home: string }) =>
  resolveSettings({ flags: input.flags ?? {}, env: input.env ?? {}, home: input.home, platform: process.platform });

describe("resolveSettings", () => {
  it("defaults to boardyard.local and no token without flags, environment, or file", async () => {
    const settings = await resolve({ home: tempDir() });
    expect(settings.server.href).toBe("http://boardyard.local/");
    expect(settings.token).toBeNull();
    expect(settings.sources).toEqual({ server: "default", token: null });
  });

  it("takes --token, then BOARDYARD_TOKEN, then the file's token", async () => {
    const dir = home('server = "farm.lan:8080"\ntoken = "from-file"\n');
    expect((await resolve({ home: dir })).token).toBe("from-file");
    expect((await resolve({ home: dir, env: { BOARDYARD_TOKEN: "from-env" } })).token).toBe("from-env");
    const flagged = await resolve({ home: dir, env: { BOARDYARD_TOKEN: "from-env" }, flags: { token: "from-flag" } });
    expect(flagged.token).toBe("from-flag");
    expect(flagged.sources.token).toBe("flag");
  });

  it("takes --server, then BOARDYARD_SERVER, then the file's server", async () => {
    const dir = home('server = "farm.lan:8080"\n');
    expect((await resolve({ home: dir })).server.href).toBe("http://farm.lan:8080/");
    expect((await resolve({ home: dir, env: { BOARDYARD_SERVER: "https://farm.example" } })).server.href).toBe(
      "https://farm.example/",
    );
    expect((await resolve({ home: dir, flags: { server: "127.0.0.1:9000" } })).server.href).toBe(
      "http://127.0.0.1:9000/",
    );
  });

  it.runIf(posix)("refuses a config file with mode 0644, with a hint to fix its permissions", async () => {
    const dir = home('token = "secret"\n', 0o644);
    const error = await resolve({ home: dir }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BoardyardError);
    expect(error).toMatchObject({ code: "config_invalid", exitCode: 1 });
    expect((error as BoardyardError).message).toContain("has mode 0644");
    expect((error as BoardyardError).hint).toBe(`Run: chmod 600 ${join(dir, CONFIG_PATH)}`);
  });

  it.runIf(posix)("accepts mode 0400 and refuses 0700", async () => {
    expect((await resolve({ home: home('token = "a"\n', 0o400) })).token).toBe("a");
    await expect(resolve({ home: home('token = "a"\n', 0o700) })).rejects.toMatchObject({ code: "config_invalid" });
  });

  it("does not check the mode on Windows", async () => {
    const dir = home('token = "secret"\n', 0o644);
    const settings = await resolveSettings({ flags: {}, env: {}, home: dir, platform: "win32" });
    expect(settings.token).toBe("secret");
  });

  it("does not read the file when the flags and environment give both values", async () => {
    const dir = home("not toml at all [", 0o644);
    const settings = await resolve({ home: dir, flags: { server: "farm.lan" }, env: { BOARDYARD_TOKEN: "t" } });
    expect(settings.token).toBe("t");
  });

  it("refuses a file that is not TOML, or whose token is not a string", async () => {
    await expect(resolve({ home: home("token = \n") })).rejects.toMatchObject({ code: "config_invalid" });
    await expect(resolve({ home: home("token = 42\n") })).rejects.toThrow("token in");
  });
});

describe("serverUrl", () => {
  it.each([
    ["boardyard.local", "http://boardyard.local/"],
    ["boardyard.local:8080", "http://boardyard.local:8080/"],
    ["[::1]:8080", "http://[::1]:8080/"],
    ["https://farm.example/boardyard", "https://farm.example/boardyard/"],
  ])("reads %s as %s", (address, url) => {
    expect(serverUrl(address, "--server").href).toBe(url);
  });

  it("refuses another scheme", () => {
    expect(() => serverUrl("ftp://farm", "--server")).toThrow("must use http or https");
  });
});

describe("by with a bad config file", () => {
  it.runIf(posix)("exits 1 and prints the chmod hint", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["boards"], {
      home: home('token = "secret"\n', 0o644),
      env: { BOARDYARD_TOKEN: "" },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("has mode 0644");
    expect(result.stderr).toContain("hint: Run: chmod 600");
    expect(result.requests).toEqual([]);
  });
});
