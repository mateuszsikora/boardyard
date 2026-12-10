import { describe, expect, it } from "vitest";
import { browserCommand, hasDisplay } from "../src/terminal.ts";

describe("the terminal of by login", () => {
  it("opens the browser with each platform's command", () => {
    const url = "http://boardyard.local/authorize";
    expect(browserCommand("darwin", url)).toEqual({ file: "open", args: [url] });
    expect(browserCommand("linux", url)).toEqual({ file: "xdg-open", args: [url] });
    // An empty title: libuv quotes the empty string as "", so cmd sees start "" <url>.
    expect(browserCommand("win32", url)).toEqual({ file: "cmd", args: ["/c", "start", "", url] });
  });

  it("finds a display on a desktop, and none over SSH without X", () => {
    expect(hasDisplay("darwin", {})).toBe(true);
    expect(hasDisplay("win32", {})).toBe(true);
    expect(hasDisplay("linux", {})).toBe(false);
    expect(hasDisplay("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(hasDisplay("darwin", { SSH_CONNECTION: "10.0.0.2 52000 10.0.0.1 22" })).toBe(false);
    expect(hasDisplay("linux", { SSH_TTY: "/dev/pts/0", DISPLAY: "localhost:10.0" })).toBe(true);
  });
});
