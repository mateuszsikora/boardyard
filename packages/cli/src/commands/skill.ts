// `by skill install` (plan U34, R25): writes the boardyard skill, a short SKILL.md that sends the agent to
// `by guide`, into an agent's skills directory (Claude Code's ~/.claude/skills unless --dir names another). Needs no
// server. Documented in docs/features/cli-user.md and docs/guides/agent-instructions.md.

import { lstat, mkdir, readFile, readlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { BoardyardError } from "@boardyard/shared";
import { parseCommand, usage } from "../args.ts";
import type { Command } from "../context.ts";
import { SKILL, SKILL_MARKER } from "../guide.ts";

const HELP = `Usage: by skill install [--dir DIR] [--force] [--json]

Install the boardyard skill for a coding agent: write DIR/boardyard/SKILL.md, a short skill that tells
the agent to run by guide. The agent then reads the instructions of the by it has, so updating by
updates them and the skill never needs it. It needs neither the server nor a token.
  --dir DIR   The agent's skills directory (default ~/.claude/skills, Claude Code's); e.g.
              .claude/skills for one project, or another agent's skills directory.
  --force     Replace a SKILL.md there that another by skill install did not write.
A skill an older by wrote is updated without --force. --json prints {"path", "status"}: status is
installed, unchanged, updated or replaced.
`;

/** The skills directory of Claude Code, relative to the home directory. */
export const DEFAULT_SKILLS_DIR = join(".claude", "skills");

export type SkillStatus = "installed" | "unchanged" | "updated" | "replaced";

/** The text of the file at `path`, or null when there is none. */
async function existing(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cannotWrite(path, error);
  }
}

function cannotWrite(path: string, error: unknown): BoardyardError {
  const cause = error instanceof Error ? error.message : String(error);
  return new BoardyardError("invalid_request", {
    message: `${path} cannot be written: ${cause}.`,
    hint: "Pass --dir with a skills directory you can write to.",
  });
}

/**
 * Refuses to write through a symbolic link at the skill's directory or file: it may lead into a checkout or a
 * dotfiles repository, whose copy `by` should not change.
 */
async function refuseLinks(path: string): Promise<void> {
  for (const each of [dirname(path), path]) {
    let link = false;
    try {
      link = (await lstat(each)).isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw cannotWrite(path, error);
    }
    if (link) {
      throw new BoardyardError("invalid_request", {
        message: `${each} is a symbolic link to ${await readlink(each)}; by skill install does not write through it.`,
        hint: "Remove the link, or pass --dir with a skills directory that holds the skill itself.",
      });
    }
  }
}

const NOTES: Record<SkillStatus, (path: string) => string> = {
  installed: (path) => `Installed the boardyard skill in ${path}; it tells the agent to run by guide.`,
  unchanged: (path) => `The boardyard skill in ${path} is up to date.`,
  updated: (path) => `Updated the boardyard skill in ${path} to the one of this by.`,
  replaced: (path) => `Replaced ${path} with the boardyard skill; it tells the agent to run by guide.`,
};

export const skillCommand: Command = {
  name: "skill",
  summary: "Install the boardyard skill for coding agents.",
  help: HELP,
  parse(args) {
    const parsed = parseCommand(args, { dir: { type: "string" }, force: { type: "boolean" } });
    const [action, ...rest] = parsed.positionals;
    if (action !== "install") {
      throw usage(
        action === undefined ? "by skill needs an action: install." : `by skill takes install, not ${action}.`,
      );
    }
    if (rest.length > 0) throw usage(`by skill install takes no arguments, not ${rest[0]}.`);
    const { dir, force } = parsed.values;
    return {
      globals: parsed.values,
      local: async (ctx) => {
        const path = join(resolve(ctx.cwd, dir ?? join(ctx.home, DEFAULT_SKILLS_DIR)), "boardyard", "SKILL.md");
        const before = await existing(path);
        const status: SkillStatus =
          before === null
            ? "installed"
            : before === SKILL
              ? "unchanged"
              : before.includes(SKILL_MARKER)
                ? "updated"
                : "replaced";
        // A link is refused first: --force would not get past it, so the refusal below must not suggest it.
        if (status !== "unchanged") await refuseLinks(path);
        if (status === "replaced" && force !== true) {
          throw new BoardyardError("invalid_request", {
            message: `${path} holds a SKILL.md that by skill install did not write; it replaces it only with --force.`,
            hint: "Pass --force to replace it, e.g. a copy of the full instructions from an older boardyard.",
          });
        }
        if (status !== "unchanged") {
          try {
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, SKILL);
          } catch (error) {
            throw cannotWrite(path, error);
          }
        }
        ctx.out.note(NOTES[status](path));
        ctx.out.result({ path, status }, () => `${path}\n`);
        return 0;
      },
    };
  },
};
