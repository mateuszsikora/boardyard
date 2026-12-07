// `by guide` and `by skill install`: the agent instructions and the skill that sends the agent to them, both without
// a server.

import { lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import packageJson from "../../package.json" with { type: "json" };
import { GUIDE, SKILL, SKILL_MARKER } from "../../src/guide.ts";
import { by, tempDir } from "../helpers.ts";

/** No server listens here: a command that sent a request would fail with server_unreachable. */
const NOWHERE = { server: { url: "http://127.0.0.1:1" } };

describe("by guide", () => {
  test("prints the instructions without contacting the server", async () => {
    const result = await by(NOWHERE, ["guide"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(GUIDE);
    expect(result.stdout).toMatch(/^## Using a boardyard farm\n/);
    expect(result.requests).toEqual([]);
  });

  test("--json prints the version and the instructions", async () => {
    const result = await by(NOWHERE, ["guide", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ version: packageJson.version, guide: GUIDE });
  });

  test("takes no arguments", async () => {
    const result = await by(NOWHERE, ["guide", "now"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("by guide takes no arguments, not now.");
  });
});

describe("by skill install", () => {
  test("writes the skill into ~/.claude/skills, then finds it up to date", async () => {
    const home = tempDir("by-home-");
    const path = join(home, ".claude", "skills", "boardyard", "SKILL.md");
    const first = await by(NOWHERE, ["skill", "install"], { home });
    expect(first.code).toBe(0);
    expect(first.stdout).toBe(`${path}\n`);
    expect(first.stderr).toContain(`Installed the boardyard skill in ${path}; it tells the agent to run by guide.`);
    expect(first.requests).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(SKILL);
    expect(SKILL).toContain("`by guide`");

    const again = await by(NOWHERE, ["skill", "install", "--json"], { home });
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toEqual({ path, status: "unchanged" });
    expect(again.stderr).toContain(`The boardyard skill in ${path} is up to date.`);
  });

  test("--dir names the skills directory, relative to the working directory", async () => {
    const cwd = tempDir("by-project-");
    const result = await by(NOWHERE, ["skill", "install", "--dir", ".claude/skills", "--json"], { cwd });
    const path = join(cwd, ".claude", "skills", "boardyard", "SKILL.md");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ path, status: "installed" });
    expect(readFileSync(path, "utf8")).toBe(SKILL);
  });

  test("replaces another SKILL.md only with --force", async () => {
    const dir = tempDir("by-skills-");
    const path = join(dir, "boardyard", "SKILL.md");
    await mkdir(join(dir, "boardyard"));
    writeFileSync(path, "---\nname: boardyard\ndescription: an old copy\n---\n\nThe full instructions.\n");

    const refused = await by(NOWHERE, ["skill", "install", "--dir", dir, "--json"]);
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stdout).error.code).toBe("invalid_request");
    expect(refused.stderr).toContain(
      `${path} holds a SKILL.md that by skill install did not write; it replaces it only with --force.`,
    );
    expect(readFileSync(path, "utf8")).toContain("an old copy");

    const forced = await by(NOWHERE, ["skill", "install", "--dir", dir, "--force", "--json"]);
    expect(forced.code).toBe(0);
    expect(JSON.parse(forced.stdout)).toEqual({ path, status: "replaced" });
    expect(readFileSync(path, "utf8")).toBe(SKILL);
  });

  test("updates a skill that an older by wrote, without --force", async () => {
    const dir = tempDir("by-skills-");
    const path = join(dir, "boardyard", "SKILL.md");
    await mkdir(join(dir, "boardyard"));
    writeFileSync(
      path,
      `---\nname: boardyard\ndescription: "an older description"\n---\n\nRun by guide.\n\n${SKILL_MARKER}\n`,
    );
    const result = await by(NOWHERE, ["skill", "install", "--dir", dir, "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ path, status: "updated" });
    expect(result.stderr).toContain(`Updated the boardyard skill in ${path} to the one of this by.`);
    expect(readFileSync(path, "utf8")).toBe(SKILL);
  });

  test("does not write through a symbolic link, even with --force", async () => {
    const checkout = tempDir("by-checkout-");
    const original = "---\nname: boardyard\ndescription: a checkout's copy\n---\n";
    writeFileSync(join(checkout, "SKILL.md"), original);
    const dir = tempDir("by-skills-");
    symlinkSync(checkout, join(dir, "boardyard"));
    const refusal = `${join(dir, "boardyard")} is a symbolic link to ${checkout}; by skill install does not write through it.`;
    // Without --force too, the link is the refusal: suggesting --force would lead nowhere.
    const plain = await by(NOWHERE, ["skill", "install", "--dir", dir]);
    expect(plain.code).toBe(2);
    expect(plain.stderr).toContain(refusal);
    expect(plain.stderr).not.toContain("--force");
    const result = await by(NOWHERE, ["skill", "install", "--dir", dir, "--force"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(refusal);
    expect(readFileSync(join(checkout, "SKILL.md"), "utf8")).toBe(original);
    expect(lstatSync(join(dir, "boardyard")).isSymbolicLink()).toBe(true);
  });

  test("a directory that cannot be written exits 2 with a hint", async () => {
    const dir = tempDir("by-skills-");
    writeFileSync(join(dir, "boardyard"), "a file where the skill's directory should be");
    const result = await by(NOWHERE, ["skill", "install", "--dir", dir]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`${join(dir, "boardyard", "SKILL.md")} cannot be written: `);
    expect(result.stderr).toContain("hint: Pass --dir with a skills directory you can write to.");
  });

  test("needs the action install", async () => {
    const none = await by(NOWHERE, ["skill"]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("by skill needs an action: install.");
    const other = await by(NOWHERE, ["skill", "remove"]);
    expect(other.code).toBe(2);
    expect(other.stderr).toContain("by skill takes install, not remove.");
  });
});
