// `by login` (docs/spec.md, "API tokens"; docs/decisions/cli.md): signs this machine in to a farm through the
// browser. It starts a sign-in request, shows the code and the address of the web UI's Authorize page, polls until
// the owner approves or denies it there, and saves the token with the server in ~/.config/boardyard/config.toml.
// The file's token goes along only to the same farm, which then replaces it. Documented in
// docs/features/cli-user.md and docs/features/cli-technical.md.

import { join } from "node:path";
import {
  BoardyardError,
  type DeviceAuthPoll,
  DeviceAuthPollSchema,
  DeviceAuthStartedSchema,
  FirstRunStatusSchema,
} from "@boardyard/shared";
import { parseCommand, usage } from "../args.ts";
import type { Client } from "../client.ts";
import {
  CONFIG_PATH,
  CONFIG_SHOWN,
  checkConfigWritable,
  DEFAULT_SERVER,
  type FileValues,
  farmOfFile,
  nonEmpty,
  readConfigFile,
  sameFarm,
  serverUrl,
  updateConfigFile,
} from "../config.ts";
import type { AccountContext, Command } from "../context.ts";
import { downgrades, newChallenge, provenFarm } from "../farm.ts";

const HELP = `Usage: by login [SERVER] [--json]

Sign this machine in to a boardyard farm through the browser: by shows a code and an address, the farm's
owner approves the code on that page, and by saves the new token with the server in
~/.config/boardyard/config.toml (mode 0600). SERVER is a host, host:port or URL; else --server,
BOARDYARD_SERVER or the file's server, else by asks in a terminal and takes boardyard.local otherwise.
When the file holds a token for the same server address, the new token replaces it and keeps its name,
leases and expiry. In a terminal, Enter opens the browser. The code is valid for 10 minutes.
--json prints {"server", "name", "expiresAt", "configPath", "replaced"}; the code goes to stderr.
Exit codes: 0 signed in; 1 denied, expired or failed; 2 usage; 7 client outdated; 130 after Ctrl+C.
`;

/** Says that `--token` has no place here; BOARDYARD_TOKEN only earns a warning at the end. */
const TOKEN_REFUSED =
  "by login gets its token from the browser; --token and BOARDYARD_TOKEN are for commands that use one.";

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * The server to sign in to: SERVER, `--server`, BOARDYARD_SERVER, the file's `server`; else, in a terminal and
 * without --json, the answer to a question; else boardyard.local.
 */
async function chooseServer(
  ctx: AccountContext,
  input: { address: string | undefined; flag: string | undefined },
  file: FileValues,
): Promise<URL> {
  const given: [string | undefined, string][] = [
    [nonEmpty(input.address), "the command line"],
    [nonEmpty(input.flag), "--server"],
    [nonEmpty(ctx.env.BOARDYARD_SERVER), "BOARDYARD_SERVER"],
    [file.server, CONFIG_SHOWN],
  ];
  for (const [value, source] of given) if (value !== undefined) return serverUrl(value, source);
  if (ctx.terminal.interactive && !ctx.out.json) {
    const answer = await ctx.terminal.ask(`Server address [${DEFAULT_SERVER}]: `, ctx.signal);
    return serverUrl(answer === "" ? DEFAULT_SERVER : answer, "the answer");
  }
  return serverUrl(DEFAULT_SERVER, "the default");
}

/** Throws `not_found` when the farm has no owner account yet, who would have to approve the sign-in. */
async function needOwner(client: Client): Promise<void> {
  const status = await client.call("getFirstRun", FirstRunStatusSchema);
  if (!status.needed) return;
  throw new BoardyardError("not_found", {
    message: `This farm has no owner account yet. Open ${client.server.href} to create it, then run by login again.`,
    hint: "",
  });
}

/** Opens the browser on Enter, until `signal` aborts; says so when it cannot. */
function openOnEnter(ctx: AccountContext, url: URL, signal: AbortSignal): void {
  void ctx.terminal.enter(signal).then(async () => {
    if (signal.aborted) return;
    if (!(await ctx.terminal.open(url.href))) ctx.out.note(`Could not open a browser; open ${url.href} yourself.`);
  });
}

/** Polls the request every `interval` seconds, or the interval a `slow_down` names, until it is decided. */
async function approval(
  ctx: AccountContext,
  client: Client,
  deviceCode: string,
  interval: number,
): Promise<Extract<DeviceAuthPoll, { status: "approved" }>> {
  for (let wait = interval; ; ) {
    await sleep(wait * 1000 * ctx.pollScale, ctx.signal);
    let answer: DeviceAuthPoll;
    try {
      answer = await client.call("pollDeviceAuth", DeviceAuthPollSchema, { json: { deviceCode } });
    } catch (error) {
      if (error instanceof BoardyardError && error.code === "not_found") {
        throw new BoardyardError("not_found", {
          message: "The sign-in request is no longer known to the farm (it expired or the server restarted).",
          hint: "Run: by login",
        });
      }
      throw error;
    }
    switch (answer.status) {
      case "pending":
        continue;
      case "slow_down":
        wait = answer.interval;
        continue;
      case "denied":
        throw new BoardyardError("sign_in_failed", {
          message: "The request was denied in the browser.",
          reason: "denied",
          hint: "Run: by login",
        });
      case "expired":
        throw new BoardyardError("sign_in_failed", {
          message: "The code expired.",
          reason: "expired",
          hint: "Run: by login",
        });
      case "approved":
        return answer;
    }
  }
}

/** Saves the token; a failure says that the token exists on the farm and how to get rid of it. */
async function save(
  ctx: AccountContext,
  server: string,
  farm: string | null,
  approved: { key: string; name: string },
): Promise<string> {
  try {
    return await updateConfigFile(ctx.home, ctx.platform, { server, token: approved.key, farm });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new BoardyardError("config_invalid", {
      message: `The farm made the token ${approved.name}, but it could not be saved: ${cause}`,
      hint: "Revoke it in the farm's web UI (Tokens), fix the file, and run by login again.",
    });
  }
}

/** The lines of a successful sign-in. */
function signedIn(server: URL, approved: Extract<DeviceAuthPoll, { status: "approved" }>): string {
  const lines = [
    `Signed in to ${server.href} as ${approved.name}; the token is in ${CONFIG_SHOWN}.`,
    approved.expiresAt === null ? "It does not expire." : `It expires on ${approved.expiresAt}.`,
  ];
  const replaced = approved.replaced;
  if (replaced !== null) {
    const leases = replaced.activeLeases;
    lines.push(
      leases.length === 0
        ? `It replaces the token ${replaced.name}.`
        : `It replaces the token ${replaced.name} and keeps its ${count(leases.length, "active lease")} (${leases.join(", ")}). A by run or by exec still running with the old token loses its tunnel and cannot release its lease; by release can.`,
    );
  }
  lines.push("Next: by boards, then by skill install.");
  return `${lines.join("\n")}\n`;
}

/**
 * What the environment overrides of what was saved, and a token left valid on another farm. `ownFarm` is true when
 * the file's token was this farm's, under this address or another one the farm proved (`ownFarm`).
 */
function warn(ctx: AccountContext, server: URL, file: FileValues, replaced: boolean, ownFarm: boolean): void {
  if (nonEmpty(ctx.env.BOARDYARD_TOKEN) !== undefined) {
    ctx.out.note(
      `BOARDYARD_TOKEN is set in this shell and overrides the token saved here${replaced ? "; the token replaced was the one in the file" : "; unset it to use the new one"}.`,
    );
  }
  const envServer = nonEmpty(ctx.env.BOARDYARD_SERVER);
  if (envServer !== undefined) {
    let overrides = true;
    try {
      overrides = !sameFarm(serverUrl(envServer, "BOARDYARD_SERVER"), server);
    } catch {
      // Not an address: it still overrides the file, and every command will say what is wrong with it.
    }
    if (overrides) {
      ctx.out.note(`BOARDYARD_SERVER is set in this shell (${envServer}) and overrides the server saved here.`);
    }
  }
  const farm = farmOfFile(file);
  const shown = farm?.href ?? file.server ?? DEFAULT_SERVER;
  if (file.token === undefined || shown === server.href) return;
  ctx.out.note(
    ownFarm
      ? `Replaced the server ${shown} in ${CONFIG_SHOWN} with ${server.href}, the same farm under another address.`
      : `Replaced the server ${shown} in ${CONFIG_SHOWN}. If it was another farm, its token is still valid there: revoke it in that farm's web UI (Tokens).`,
  );
}

async function login(
  ctx: AccountContext,
  input: { address: string | undefined; flag: string | undefined },
): Promise<number> {
  const file = (await readConfigFile(join(ctx.home, CONFIG_PATH), ctx.platform, { checkMode: false })) ?? {};
  const server = await chooseServer(ctx, input, file);
  await checkConfigWritable(ctx.home);
  // Polls go without a token: the one in the file stops working once the sign-in replaces it.
  const plain = ctx.client(server, null);
  // The farm proves who it is at this address; its ID is saved with the token.
  const challenge = newChallenge();
  const version = await plain.checkVersion(challenge);
  const proven = provenFarm(version, challenge, server);
  await needOwner(plain);

  // The file's token goes along, and is replaced, only to the farm it belongs to (docs/decisions/cli.md): the file's
  // address, or a farm that proved the file's farm ID.
  const farm = farmOfFile(file);
  const sameAddress = farm !== null && sameFarm(farm, server);
  // Never from HTTPS to plain HTTP, which the proof cannot tell apart.
  const same = sameAddress || (proven !== null && file.farm === proven && !downgrades(file, server));
  const bearer = same ? (file.token ?? null) : null;
  let started: ReturnType<typeof DeviceAuthStartedSchema.parse>;
  try {
    started = await ctx.client(server, bearer).call("startDeviceAuth", DeviceAuthStartedSchema, {
      json: {
        client: { hostname: ctx.hostname.slice(0, 64) || "unknown", version: ctx.version, platform: ctx.platform },
      },
    });
  } catch (error) {
    if (error instanceof BoardyardError && error.code === "not_found") {
      throw new BoardyardError("not_found", {
        message: `The farm's server (${version.server}) has no browser sign-in; update it, or create a token in its web UI (Tokens).`,
        hint: "",
      });
    }
    throw error;
  }

  const url = new URL(started.verificationPath, server);
  const minutes = Math.round(started.expiresIn / 60);
  ctx.out.note(`To sign in, open ${url.href} and enter the code ${started.userCode} (valid for ${minutes} minutes).`);
  if (started.replaces !== null) {
    ctx.out.note(`The new token replaces ${started.replaces.name}, the one in ${CONFIG_SHOWN}, and keeps its leases.`);
  }
  const stopEnter = new AbortController();
  const enterSignal = AbortSignal.any([ctx.signal, stopEnter.signal]);
  if (ctx.terminal.interactive && !ctx.out.json && ctx.terminal.display) {
    ctx.out.note("Press Enter to open it in the browser.");
    openOnEnter(ctx, url, enterSignal);
  }
  ctx.out.note("Waiting for the approval…");

  let approved: Extract<DeviceAuthPoll, { status: "approved" }>;
  try {
    approved = await approval(ctx, plain, started.deviceCode, started.interval);
  } finally {
    stopEnter.abort();
  }
  const configPath = await save(
    ctx,
    sameAddress && file.server !== undefined ? file.server : server.href,
    proven,
    approved,
  );
  ctx.out.result(
    {
      server: server.href,
      name: approved.name,
      expiresAt: approved.expiresAt,
      configPath,
      replaced: approved.replaced,
    },
    () => signedIn(server, approved),
  );
  warn(ctx, server, file, approved.replaced !== null, same);
  return 0;
}

export const loginCommand: Command = {
  name: "login",
  summary: "Sign in to a farm through the browser and save the token.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, {});
    const [address, ...rest] = parsed.positionals;
    if (rest.length > 0) throw usage(`by login takes one server address, not also ${rest[0]}.`);
    if (parsed.values.token !== undefined) throw usage(TOKEN_REFUSED);
    return { globals: parsed.values, account: (ctx) => login(ctx, { address, flag: parsed.values.server }) };
  },
};
