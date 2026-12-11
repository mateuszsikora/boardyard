// `by logout` (docs/spec.md, "API tokens"; docs/decisions/cli.md): revokes the token `by` uses on its farm
// (`DELETE /api/v1/token`) and, when it came from ~/.config/boardyard/config.toml, removes it from the file. The
// file's token goes only to the file's farm. Refused while the token holds leases or queued tickets, unless --force
// ends them. Documented in docs/features/cli-user.md and docs/features/cli-technical.md.

import { BoardyardError, type TokenRevoked, TokenRevokedSchema } from "@boardyard/shared";
import { parseCommand, usage } from "../args.ts";
import {
  CONFIG_SHOWN,
  DEFAULT_SERVER,
  farmOfFile,
  resolveSettings,
  SOURCE_NAMES,
  sameFarm,
  TOKEN_SOURCE_NAMES,
  updateConfigFile,
} from "../config.ts";
import type { AccountContext, Command } from "../context.ts";
import { downgrades, newChallenge, provenFarm } from "../farm.ts";

const HELP = `Usage: by logout [--force] [--json]

Sign this machine out of its farm: revoke the token by uses and, when it is the one in
~/.config/boardyard/config.toml, remove it from the file (the server stays). A token that holds active
leases or queued tickets is refused (exit 1) unless --force, which ends them.
  --force   End the token's leases and cancel its queued tickets with it.
The file's token is sent only to the file's server: with another --server or BOARDYARD_SERVER, by logout
exits 2 and sends nothing. A token from BOARDYARD_TOKEN or --token is revoked, and the file is left as it is.
--json prints {"server", "name", "endedLeases", "cancelledTickets", "file"}: file is removed or untouched.
`;

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const ids = (list: readonly string[]) => (list.length === 0 ? "" : ` (${list.join(", ")})`);

type FileOutcome = "removed" | "untouched";

function result(
  ctx: AccountContext,
  server: URL,
  outcome: { name: string | null; revoked?: TokenRevoked; file: FileOutcome },
  text: string,
): number {
  ctx.out.result(
    {
      server: server.href,
      name: outcome.name,
      endedLeases: outcome.revoked?.endedLeases ?? [],
      cancelledTickets: outcome.revoked?.cancelledTickets ?? [],
      file: outcome.file,
    },
    () => `${text}\n`,
  );
  return 0;
}

/** The sentence about what --force ended, or "" when it ended nothing. */
function ended(revoked: TokenRevoked): string {
  const { endedLeases, cancelledTickets } = revoked;
  if (endedLeases.length === 0 && cancelledTickets.length === 0) return "";
  return `\nEnded ${count(endedLeases.length, "lease")}${ids(endedLeases)} and cancelled ${count(cancelledTickets.length, "ticket")}${ids(cancelledTickets)}.`;
}

async function logout(
  ctx: AccountContext,
  flags: { server?: string; token?: string; force: boolean },
): Promise<number> {
  const settings = await resolveSettings({
    flags: { server: flags.server, token: flags.token },
    env: ctx.env,
    home: ctx.home,
    platform: ctx.platform,
  });
  const { server, token, sources } = settings;
  if (token === null || sources.token === null) {
    return result(
      ctx,
      server,
      { name: null, file: "untouched" },
      `by has no token for ${server.href}; nothing to sign out.`,
    );
  }
  const fromFile = sources.token === "config";
  const file = settings.file ?? {};
  const farm = farmOfFile(file);
  // The file's token belongs to the file's farm: an answer from another server must not remove it. Another address
  // is that farm only when it proves the file's farm ID, which the version check, sent without the token, asks for.
  const otherAddress = fromFile && (farm === null || !sameFarm(farm, server));
  // Never from HTTPS to plain HTTP, which the proof cannot tell apart.
  const challenge = otherAddress && file.farm !== undefined && !downgrades(file, server) ? newChallenge() : undefined;
  const refuse = () => {
    const shown = farm?.href ?? file.server ?? DEFAULT_SERVER;
    return new BoardyardError("invalid_request", {
      message: `${CONFIG_SHOWN} holds a token for ${shown}, not ${server.href}; run by logout without ${SOURCE_NAMES[sources.server]}, or with --server ${shown}.`,
      hint: "",
    });
  };
  if (otherAddress && challenge === undefined) throw refuse();
  const version = await ctx.client(server, null).checkVersion(challenge);
  if (challenge !== undefined && provenFarm(version, challenge, server) !== file.farm) throw refuse();
  const client = ctx.client(server, token);
  let revoked: TokenRevoked;
  const tries = { count: 0 };
  try {
    revoked = await client.call("revokeOwnToken", TokenRevokedSchema, {
      query: { force: flags.force ? "true" : undefined },
      tries,
    });
  } catch (error) {
    if (!(error instanceof BoardyardError)) throw error;
    if (error.code === "unauthorized") {
      // Refused on a resend: an earlier try whose answer was lost may have revoked the token, and what it ended.
      const resent = tries.count > 1;
      if (!fromFile) {
        throw new BoardyardError("unauthorized", {
          message: resent
            ? `The token from ${TOKEN_SOURCE_NAMES[sources.token]} is not valid on ${server.href}; an earlier try whose answer was lost may have revoked it.`
            : `The token from ${TOKEN_SOURCE_NAMES[sources.token]} is not valid on ${server.href}; nothing was revoked.`,
          hint: "",
        });
      }
      await updateConfigFile(ctx.home, ctx.platform, { token: null });
      return result(
        ctx,
        server,
        { name: null, file: "removed" },
        resent
          ? `The token in ${CONFIG_SHOWN} is no longer valid on ${server.href}; an earlier try whose answer was lost may have revoked it${flags.force ? ", and by cannot list what that ended" : ""}. Removed it from the file.`
          : `The token in ${CONFIG_SHOWN} was no longer valid on ${server.href}; removed it from the file.`,
      );
    }
    if (error.code === "token_in_use") {
      throw new BoardyardError("token_in_use", {
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
        hint: "Release them first, or run by logout --force to end them.",
      });
    }
    throw error;
  }
  const name = revoked.token.name;
  if (!fromFile) {
    const unset = sources.token === "env" ? "; unset BOARDYARD_TOKEN" : "";
    return result(
      ctx,
      server,
      { name, revoked, file: "untouched" },
      `Revoked the token ${name} on ${server.href}. ${CONFIG_SHOWN} was left as it is${unset}.${ended(revoked)}`,
    );
  }
  await updateConfigFile(ctx.home, ctx.platform, { token: null });
  return result(
    ctx,
    server,
    { name, revoked, file: "removed" },
    `Signed out of ${server.href}: revoked the token ${name} and removed it from ${CONFIG_SHOWN}.${ended(revoked)}`,
  );
}

export const logoutCommand: Command = {
  name: "logout",
  summary: "Revoke this machine's token and remove it from the config file.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, { force: { type: "boolean" } });
    if (parsed.positionals.length > 0) throw usage(`by logout takes no arguments, not ${parsed.positionals[0]}.`);
    const { server, token, force } = parsed.values;
    return {
      globals: parsed.values,
      account: (ctx) =>
        logout(ctx, {
          ...(server === undefined ? {} : { server }),
          ...(token === undefined ? {} : { token }),
          force: force === true,
        }),
    };
  },
};
