// The parity tests of the agent surfaces (plan U34, R22 to R25, KTD13, KTD17, KTD19): every agent-scoped operation of
// the registry is exposed by a `by` command and a `by mcp` tool, or excluded from one with a reason; every error code
// has a `by` exit code and comes out of `by mcp` as a tool error with the API's error body; `by guide` repeats the
// agent instructions word for word, and the boardyard skill is the one `by skill install` writes. Nothing here needs
// esp32sim, so CI runs it in its `checks` job too: `node --test test/e2e/parity.test.ts`.
// Documented in docs/guides/agent-instructions.md and docs/features/sim-boards-technical.md#end-to-end-test.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Client } from "../../packages/cli/src/client.ts";
import type { Context } from "../../packages/cli/src/context.ts";
import { GUIDE, SKILL, SKILL_DESCRIPTION, SKILL_MARKER } from "../../packages/cli/src/guide.ts";
import { CLIENT_VERSION, COMMANDS, main } from "../../packages/cli/src/main.ts";
import { createMcpServer, TOOLS } from "../../packages/cli/src/mcp/server.ts";
import { Output } from "../../packages/cli/src/output.ts";
import { connectInProcessAgent } from "../../packages/cli/test/mcp/stdio-agent.ts";
import {
  API_VERSION,
  ERROR_CODES,
  ERRORS,
  ErrorBodySchema,
  type ErrorCode,
  EXIT_CODES,
  errorBody,
  OPERATIONS,
  type OperationSpec,
} from "../../packages/shared/src/index.ts";

/** A surface leaves an operation out on purpose; `excluded` says why and what the agent uses instead. */
type Excluded = { readonly excluded: string };

/**
 * How an agent reaches one agent operation: the `by` commands and the `by mcp` tools through which it gets the
 * operation's answer or its effect, or the reason a surface leaves it out. A command or tool that sends the request
 * only for its own bookkeeping (`by attach` checking the lease before it listens) does not count.
 */
type Surfaces = { readonly cli: readonly string[] | Excluded; readonly mcp: readonly string[] | Excluded };

const NOT_A_FARM_OPERATION = {
  excluded: "The API's own description, for generating clients: no farm operation, and any HTTP client reads it.",
};

/** One row per agent operation of the registry. A new agent route fails the test until it has its row. */
const SURFACES: Readonly<Record<string, Surfaces>> = {
  getOpenApi: { cli: NOT_A_FARM_OPERATION, mcp: NOT_A_FARM_OPERATION },
  listBoards: { cli: ["boards"], mcp: ["list_boards"] },
  getBoard: {
    cli: {
      excluded:
        "by boards --json carries every field of a board but its recent leases, which an agent does not act on.",
    },
    mcp: ["get_board"],
  },
  createLease: { cli: ["acquire", "run", "exec"], mcp: ["acquire"] },
  listLeases: {
    cli: {
      excluded:
        "No command lists leases: by acquire prints the lease ID, and by run and by exec hold theirs from grant to release. An agent that lost an ID uses by mcp's list_my_leases.",
    },
    mcp: ["list_my_leases"],
  },
  getLease: {
    cli: {
      excluded:
        "No command prints a lease: by acquire --json prints it as granted, and attach, monitor and exec exit 5 when it ends.",
    },
    mcp: ["get_lease"],
  },
  renewLease: { cli: ["exec"], mcp: ["renew"] },
  releaseLease: { cli: ["release", "run", "exec"], mcp: ["release"] },
  resetBoard: { cli: ["reset", "run"], mcp: ["reset"] },
  powerBoard: { cli: ["power"], mcp: ["power"] },
  flashBoard: { cli: ["flash", "run"], mcp: ["flash"] },
  readLog: {
    cli: {
      excluded:
        "The captures of flash, reset and run and the live output of monitor carry the board's output; reading the session log from a cursor is by mcp's read_serial.",
    },
    mcp: ["read_serial"],
  },
  openTunnel: { cli: ["attach", "monitor", "exec"], mcp: ["open_tunnel", "write_serial"] },
  getTicket: {
    cli: {
      excluded:
        "by acquire, run and exec wait in the queue themselves and learn the ticket's state from its heartbeats.",
    },
    mcp: ["acquire", "wait_ticket"],
  },
  heartbeatTicket: {
    cli: ["acquire", "run", "exec"],
    mcp: {
      excluded:
        "by mcp heartbeats the tickets its acquire created in the background, while the agent keeps calling tools (KTD19); no tool sends it.",
    },
  },
  cancelTicket: {
    cli: ["acquire", "run", "exec"],
    mcp: {
      excluded:
        "No tool cancels a ticket: acquire cancels its own only when its call is cancelled, and a ticket it returned stays queued until wait_ticket gets its lease, by mcp exits, or the agent calls no tool for the request's idleTimeout.",
    },
  },
  listEvents: {
    cli: {
      excluded:
        "by acquire, run and exec follow their ticket through WS /events; reading past events is by mcp's get_events.",
    },
    mcp: ["get_events"],
  },
  subscribeEvents: { cli: ["acquire", "run", "exec"], mcp: ["acquire", "wait_ticket"] },
  revokeOwnToken: {
    cli: ["logout"],
    mcp: { excluded: "Signing out is the user's step; an agent does not revoke its own token." },
  },
};

/** Commands and tools that send no agent operation of their own, with why. */
const LOCAL_ONLY: { readonly cli: Readonly<Record<string, string>>; readonly mcp: Readonly<Record<string, string>> } = {
  cli: {
    mcp: "Serves the by mcp tools, which have rows of their own.",
    guide: "Prints the agent instructions built into by; needs no server.",
    skill: "Writes the boardyard skill into a local skills directory; needs no server.",
    login:
      "Signs the machine in through the browser with public routes, which no agent operation covers; the owner approves it in the web UI.",
  },
  mcp: { close_tunnel: "Closes a local port that open_tunnel opened; nothing is sent to the server." },
};

type Named = { readonly name: string };

/** What is wrong with the coverage of the agent operations by the two surfaces; empty when nothing is. */
function parityProblems(input: {
  operations: readonly OperationSpec[];
  surfaces: Readonly<Record<string, Surfaces>>;
  commands: readonly Named[];
  tools: readonly Named[];
  localOnly: typeof LOCAL_ONLY;
}): string[] {
  const problems: string[] = [];
  const names = { cli: new Set(input.commands.map((c) => c.name)), mcp: new Set(input.tools.map((t) => t.name)) };
  const label = { cli: "by command", mcp: "by mcp tool" } as const;
  const used = { cli: new Set<string>(), mcp: new Set<string>() };
  const agent = input.operations.filter((operation) => operation.scope === "agent");
  for (const operation of agent) {
    if (!Object.hasOwn(input.surfaces, operation.id)) {
      problems.push(
        `Agent operation ${operation.id} (${operation.method} ${operation.path}) has no row in SURFACES: name the by commands and by mcp tools that expose it, or exclude it from a surface with a reason.`,
      );
    }
  }
  for (const [id, row] of Object.entries(input.surfaces)) {
    const operation = input.operations.find((each) => each.id === id);
    if (operation === undefined) problems.push(`SURFACES has a row for ${id}, which is not in the registry.`);
    else if (operation.scope !== "agent") {
      problems.push(`SURFACES has a row for ${id}, whose scope is ${operation.scope}: agent tokens cannot call it.`);
    }
    for (const surface of ["cli", "mcp"] as const) {
      const side = row[surface];
      if ("excluded" in side) {
        if (side.excluded.trim() === "") problems.push(`${id} is excluded from the ${surface} without a reason.`);
        continue;
      }
      if (side.length === 0) problems.push(`${id} names no ${label[surface]}; exclude it with a reason instead.`);
      for (const name of side) {
        used[surface].add(name);
        if (!names[surface].has(name))
          problems.push(`${id} names the ${label[surface]} ${name}, which does not exist.`);
      }
    }
  }
  for (const surface of ["cli", "mcp"] as const) {
    for (const name of names[surface]) {
      const local = Object.hasOwn(input.localOnly[surface], name);
      if (!used[surface].has(name) && !local) {
        problems.push(
          `The ${label[surface]} ${name} exposes no agent operation: add it to the rows of the operations it sends, or to LOCAL_ONLY with a reason.`,
        );
      }
      if (used[surface].has(name) && local)
        problems.push(`The ${label[surface]} ${name} is in SURFACES and LOCAL_ONLY.`);
    }
    for (const name of Object.keys(input.localOnly[surface])) {
      if (!names[surface].has(name))
        problems.push(`LOCAL_ONLY names the ${label[surface]} ${name}, which does not exist.`);
    }
  }
  return problems;
}

/** What is wrong with the exit codes of the error table; empty when nothing is. */
function exitCodeProblems(
  errors: Readonly<Record<string, { readonly exit: string }>>,
  exitCodes: Readonly<Record<string, number>>,
): string[] {
  const problems: string[] = [];
  for (const [code, spec] of Object.entries(errors)) {
    if (!Object.hasOwn(exitCodes, spec.exit))
      problems.push(`Error code ${code} has the exit ${spec.exit}, which EXIT_CODES lacks.`);
    else if (exitCodes[spec.exit] === EXIT_CODES.ok) problems.push(`Error code ${code} exits 0, as a success would.`);
  }
  return problems;
}

const REAL = { operations: OPERATIONS, surfaces: SURFACES, commands: COMMANDS, tools: TOOLS, localOnly: LOCAL_ONLY };

describe("agent operations", () => {
  test("every agent operation has a by command and a by mcp tool, or is excluded from one with a reason", () => {
    assert.deepEqual(parityProblems(REAL), []);
  });

  test("an agent operation without a row fails", () => {
    const added: OperationSpec = {
      id: "eraseBoard",
      transport: "http",
      method: "POST",
      path: "/api/v1/leases/:id/erase",
      scope: "agent",
      resend: "never",
      perBoard: true,
      summary: "Erase a board's flash",
    };
    const problems = parityProblems({ ...REAL, operations: [...OPERATIONS, added] });
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /^Agent operation eraseBoard \(POST \/api\/v1\/leases\/:id\/erase\) has no row/);
  });

  test("a row naming a command or tool that does not exist fails", () => {
    const problems = parityProblems({
      ...REAL,
      surfaces: { ...SURFACES, powerBoard: { cli: ["power"], mcp: ["power_cycle"] } },
    });
    assert.ok(
      problems.includes("powerBoard names the by mcp tool power_cycle, which does not exist."),
      problems.join("\n"),
    );
  });

  test("a command or tool that is in no row fails", () => {
    const problems = parityProblems({ ...REAL, tools: [...TOOLS, { name: "erase" }] });
    assert.deepEqual(problems, [
      "The by mcp tool erase exposes no agent operation: add it to the rows of the operations it sends, or to LOCAL_ONLY with a reason.",
    ]);
  });

  test("a row for an owner operation fails, since agent tokens cannot call it", () => {
    const problems = parityProblems({
      ...REAL,
      surfaces: { ...SURFACES, getStatus: { cli: ["boards"], mcp: ["list_boards"] } },
    });
    assert.deepEqual(problems, [
      "SURFACES has a row for getStatus, whose scope is owner: agent tokens cannot call it.",
    ]);
  });
});

describe("error codes", () => {
  test("every error code has a by exit code other than 0", () => {
    assert.deepEqual(exitCodeProblems(ERRORS, EXIT_CODES), []);
  });

  test("an error code without an exit code fails", () => {
    const added = { ...ERRORS, board_on_fire: { ...ERRORS.flash_failed, exit: "on_fire" } };
    assert.deepEqual(exitCodeProblems(added, EXIT_CODES), [
      "Error code board_on_fire has the exit on_fire, which EXIT_CODES lacks.",
    ]);
  });

  /** A farm at FARM that answers its version, then `code`'s error body to every other request. */
  function failingFarm(code: ErrorCode) {
    const requests: string[] = [];
    const fetch = async (url: URL, init: RequestInit) => {
      requests.push(`${init.method ?? "GET"} ${url.pathname}`);
      if (url.pathname === "/api/version") {
        return Response.json({
          server: CLIENT_VERSION,
          apis: [API_VERSION],
          clients: { min: "0.0.0", below: "99.0.0" },
        });
      }
      // A client-only code has no status of its own; it still has to come out right from any error answer.
      return Response.json(errorBody(code, { reason: "parity" }), { status: ERRORS[code].status ?? 409 });
    };
    return { fetch, requests };
  }

  const FARM = "http://farm.test";
  const LEASE = "lease_parity";

  test("by exits with each code's exit code and prints its error body with --json", async () => {
    const home = await mkdtemp(join(tmpdir(), "by-parity-"));
    try {
      for (const code of ERROR_CODES) {
        const { fetch, requests } = failingFarm(code);
        let stdout = "";
        let stderr = "";
        const exit = await main(["power", LEASE, "cycle", "--json", "--server", FARM, "--token", "t"], {
          stdout: (chunk) => {
            stdout += String(chunk);
          },
          stderr: (text) => {
            stderr += text;
          },
          env: {},
          cwd: home,
          home,
          platform: process.platform,
          signal: new AbortController().signal,
          fetch,
        });
        // `power` is never resent, so a retryable code is not sent again.
        assert.deepEqual(requests, ["GET /api/version", `POST /api/v1/leases/${LEASE}/power`], code);
        assert.equal(exit, EXIT_CODES[ERRORS[code].exit], `${code}: ${stderr}`);
        const body = ErrorBodySchema.parse(JSON.parse(stdout));
        assert.equal(body.error.code, code);
        assert.equal(body.error.reason, "parity");
        assert.equal(body.error.retryable, ERRORS[code].retryable, code);
        assert.equal(body.error.hint, ERRORS[code].hint, code);
        assert.ok(stderr.includes(`hint: ${ERRORS[code].hint}`), `${code}: ${stderr}`);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("by mcp answers each code as a tool error whose text is the API's error body", async () => {
    // One server for every code: its farm answers the error of `current`.
    let current: ErrorCode = ERROR_CODES[0];
    const controller = new AbortController();
    const ctx: Context = {
      client: new Client({
        server: new URL(`${FARM}/`),
        token: "t",
        version: CLIENT_VERSION,
        signal: controller.signal,
        fetch: (url, init) => failingFarm(current).fetch(url, init),
      }),
      out: new Output({ stdout: () => {}, stderr: () => {} }, false),
      signal: controller.signal,
      cwd: process.cwd(),
      heartbeatCapMs: 200,
      cleanupTimeoutMs: 1000,
      childStdio: "pipe",
    };
    const mcp = createMcpServer(ctx, { version: CLIENT_VERSION });
    const agent = await connectInProcessAgent((transport) => mcp.connect(transport));
    try {
      for (const code of ERROR_CODES) {
        current = code;
        const result = await agent.client.callTool({ name: "power", arguments: { leaseId: LEASE, action: "cycle" } });
        assert.equal(result.isError, true, code);
        const [content] = result.content as { type: string; text: string }[];
        assert.equal(content?.type, "text");
        const body = ErrorBodySchema.parse(JSON.parse(content?.text ?? ""));
        assert.deepEqual(body, errorBody(code, { reason: "parity" }), code);
      }
    } finally {
      await agent.close();
      await mcp.close();
    }
  });
});

describe("agent instructions", () => {
  /**
   * The instructions run from this heading to the end of the guide: what is pasted into CLAUDE.md, and what
   * `by guide` prints. A section added after them in the guide would have to be in GUIDE too.
   */
  const HEADING = "## Using a boardyard farm\n";
  const GUIDE_DOC = new URL("../../docs/guides/agent-instructions.md", import.meta.url);
  const SKILL_FILE = new URL("../../skills/boardyard/SKILL.md", import.meta.url);

  test("GUIDE, which by guide prints, repeats the instructions of the guide word for word", async () => {
    const guide = await readFile(GUIDE_DOC, "utf8");
    const start = guide.indexOf(HEADING);
    assert.ok(start > 0, `docs/guides/agent-instructions.md has no ${HEADING.trim()}`);
    assert.equal(
      GUIDE,
      guide.slice(start),
      "GUIDE in packages/cli/src/guide.ts must repeat the section of docs/guides/agent-instructions.md from its heading Using a boardyard farm to the end; change both together.",
    );
  });

  test("skills/boardyard/SKILL.md is the skill by skill install writes", async () => {
    const skill = await readFile(SKILL_FILE, "utf8");
    assert.equal(skill, SKILL, "skills/boardyard/SKILL.md must equal SKILL in packages/cli/src/guide.ts");
    const frontmatter = /^---\nname: boardyard\ndescription: ([^\n]+)\n---\n\n/.exec(skill);
    assert.ok(frontmatter, "skills/boardyard/SKILL.md starts with front matter that has a name and a description");
    // A JSON string is a YAML double-quoted scalar, so the description stays valid whatever it says.
    assert.equal(JSON.parse(frontmatter[1] ?? ""), SKILL_DESCRIPTION);
    assert.ok(
      skill.endsWith(`${SKILL_MARKER}\n`),
      "the skill ends with SKILL_MARKER, by which by skill install knows it",
    );
    assert.match(skill, /`by guide`/);
  });
});
