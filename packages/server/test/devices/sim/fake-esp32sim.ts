import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * The source of an `esp32sim` stand-in: a WebSocket server on the `--web` port that prints the line the server waits
 * for and announces an ESP32, so the actual child process and its WebSocket run without ROMs in unit CI. With
 * `pidFile` it writes its PID there and appends a `1` to `<pidFile>.connections` for each connection.
 */
export function fakeEsp32simSource(pidFile?: string): string {
  const record =
    pidFile === undefined ? "" : `require("node:fs").appendFileSync(${JSON.stringify(`${pidFile}.connections`)}, "1");`;
  return `
    const { WebSocketServer } = require(${JSON.stringify(createRequire(import.meta.url).resolve("ws"))});
    const port = Number(process.argv.at(-1));
    const server = new WebSocketServer({host: "127.0.0.1", port});
    server.on("listening", () => console.error("board UI: http://127.0.0.1:" + port + "/"));
    server.on("connection", ws => {
      ${record}
      ws.send(JSON.stringify({t: "board", chip: "esp32"}));
    });
    ${pidFile === undefined ? "" : `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`}
  `;
}

/** Writes `code` as an executable `esp32sim` Node script in `dir`, which the test puts first on PATH. */
export function installEsp32sim(dir: string, code: string): Promise<void> {
  return writeFile(join(dir, "esp32sim"), `#!${process.execPath}\n${code}`, { mode: 0o755 });
}
