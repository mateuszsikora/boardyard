# Getting started

For a person setting up boardyard from nothing: the farm on a Raspberry Pi, the `by` CLI on the machine where you or your coding agent work, and the token that connects the two. Each step links to the document with the details; at the end, `by guide` takes over and explains how to use the farm.

## 1. Run the farm

On a Raspberry Pi 4 (or another 64-bit Linux host with Docker and its Compose plugin), follow [the install guide](install.md):

1. Remove the host services that take serial devices, ModemManager and brltty ([before the first start](install.md#before-the-first-start-services-that-take-serial-devices)).
2. Name the host `boardyard`, so the farm is `boardyard.local` on your network ([the host name](install.md#the-host-name)).
3. Download the release's `docker-compose.yml`, check it against `SHA256SUMS`, and start it with `docker compose up -d` ([installing](install.md#installing)).
4. Plug the boards into the USB hub. The farm finds them by itself; the web UI shows each one as it is detected ([boards](../features/boards-user.md)).

`http://boardyard.local/healthz` answers `{"status":"ok"}` once the server runs.

## 2. Create the owner account

Open `http://boardyard.local` in a browser. A fresh farm shows the account creation screen: enter an email and a password, and **Create account** signs you in ([creating the owner account](../features/web-ui-user.md#creating-the-owner-account)). There is one account, the owner's; agents and other people use tokens the owner creates.

While you are there, give each board tags and a note that say what is on it beyond the chip, such as a display or the kind of PSRAM, so agents can choose the right board ([describing a board for agents](../features/boards-user.md#describing-a-board-for-agents)).

## 3. Install `by`

On the machine where you or your agent work, install the `by` of the same version as the farm's server. `http://boardyard.local/api/version` shows it as `server`:

```bash
npm install -g boardyard@<server version>   # Node.js 24 or later; versions from 0.2.0
```

Without Node.js, take the standalone binary for your system from the same GitHub Release ([the CLI](../features/cli-user.md)). A `by` outside the range of clients the server supports stops every command with exit 7 and names the version to install.

## 4. Point `by` at the farm

In the web UI, open **Tokens** and click **New token**. Enter a name for the machine or agent, for example `laptop-claude`, and click **Create token**. The dialog shows the token once and, under it, a command; click **Copy the command** and run it in a shell on the machine from step 3. It writes the farm's address and the token to `~/.config/boardyard/config.toml`, readable only by you, where every later `by` command finds them ([agent tokens](../features/auth-user.md#agent-tokens)). The command is for a POSIX shell (Linux, macOS, WSL); on Windows, write its two lines, `server = "…"` and `token = "…"`, to `%USERPROFILE%\.config\boardyard\config.toml` yourself, or set `BOARDYARD_SERVER` and `BOARDYARD_TOKEN`. Tick **I have saved the token** and close the dialog.

Until this is done, every `by` command that needs the farm stops with:

```text
by: by has no token for the farm at http://boardyard.local, and the farm answers only with one.
```

The command saves the address you opened the web UI by, or, when that was `localhost` or `127.0.0.1` (through an SSH tunnel, for example), the farm's `.local` name. If this machine reaches the farm by another one (for example its IP address, when `.local` names do not resolve here), change `server` in the file ([point `by` at the farm](../features/cli-user.md#point-by-at-the-farm)).

## 5. Check

```bash
by boards
```

lists the boards you plugged in, with their chip, interfaces and status. A board that is still `cleaning` or `probing` becomes `free` within a minute or two.

## 6. Give your agent the farm

- Install the boardyard skill, which tells a coding agent when to use the farm and to run `by guide` first: `by skill install` writes it for Claude Code; `--dir` names another agent's skills directory ([agent instructions](agent-instructions.md)).
- To let the agent use the farm through MCP tools as well as the shell, register `by mcp` with it, for Claude Code `claude mcp add boardyard -- by mcp` ([the MCP server](../features/mcp-user.md#register-it-with-your-agent)).

## 7. Use the farm

```bash
by guide
```

prints how to use the farm with the `by` you installed: how to choose a board, lease it, flash it, read its serial output and release it, and which errors not to retry. It is written for agents, and the skill sends them there; for every command and option, see [the CLI](../features/cli-user.md).
