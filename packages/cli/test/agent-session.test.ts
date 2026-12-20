import { ErrorBodySchema, LeaseSchema, SESSION_HEADER } from "@boardyard/shared";
import { describe, expect, it } from "vitest";
import { agentSession } from "../src/agent-session.ts";
import { by, startFarm } from "./helpers.ts";

describe("agentSession", () => {
  it("takes BOARDYARD_SESSION, then Claude Code's session ID, then a new one for by mcp only", () => {
    expect(agentSession({ BOARDYARD_SESSION: "task-7", CLAUDE_CODE_SESSION_ID: "cc-1" }, true)).toBe("task-7");
    expect(agentSession({ BOARDYARD_SESSION: "", CLAUDE_CODE_SESSION_ID: "cc-1" }, false)).toBe("cc-1");
    expect(agentSession({}, false)).toBeNull();
    const first = agentSession({}, true);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(agentSession({}, true)).not.toBe(first);
    // A harness variable that is no session ID is passed over.
    expect(agentSession({ CLAUDE_CODE_SESSION_ID: "has space" }, false)).toBeNull();
  });

  it("refuses a BOARDYARD_SESSION that is not 1 to 128 visible ASCII characters", () => {
    for (const value of ["has space", "x".repeat(129)]) {
      expect(() => agentSession({ BOARDYARD_SESSION: value }, false)).toThrow(
        "BOARDYARD_SESSION is not a session ID: give 1 to 128 visible ASCII characters, e.g. a UUID.",
      );
    }
  });
});

describe("by and the agent session", () => {
  it("sends the session with every request, and the lease records it", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--json"], {
      env: { CLAUDE_CODE_SESSION_ID: "0b6c1f0e-8d2a-4b55-9c1e-2f4a5d6e7f80" },
    });
    expect(result.code).toBe(0);
    expect(LeaseSchema.parse(JSON.parse(result.stdout)).session).toBe("0b6c1f0e-8d2a-4b55-9c1e-2f4a5d6e7f80");
    for (const request of result.requests) {
      expect(request.headers[SESSION_HEADER], request.path).toBe("0b6c1f0e-8d2a-4b55-9c1e-2f4a5d6e7f80");
    }

    const plain = await by(farm, ["acquire", "--chip", "esp32", "--json"]);
    expect(plain.code).toBe(0);
    expect(LeaseSchema.parse(JSON.parse(plain.stdout)).session).toBeNull();
    expect(plain.requests.every((request) => request.headers[SESSION_HEADER] === undefined)).toBe(true);
  });

  it("sends no session without the token, as to a server the file's token is withheld from", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["boards", "--json"], {
      env: { BOARDYARD_TOKEN: "", BOARDYARD_SESSION: "task-7" },
    });
    expect(result.code).toBe(1);
    expect(result.requests.map((request) => request.path)).toEqual(["/api/version"]);
    expect(result.requests[0]?.headers[SESSION_HEADER]).toBeUndefined();
  });

  it("exits 2 without sending anything when BOARDYARD_SESSION is no session ID", async () => {
    const farm = await startFarm();
    const result = await by(farm, ["acquire", "--chip", "esp32c6", "--json"], {
      env: { BOARDYARD_SESSION: "my session" },
    });
    expect(result.code).toBe(2);
    expect(result.requests).toEqual([]);
    expect(ErrorBodySchema.parse(JSON.parse(result.stdout)).error).toMatchObject({
      code: "invalid_request",
      details: { field: "BOARDYARD_SESSION" },
    });
  });
});
