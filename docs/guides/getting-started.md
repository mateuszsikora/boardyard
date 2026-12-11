# Getting started

For a person setting up boardyard from nothing: the farm on a Raspberry Pi, the `by` CLI on the machine where you or your coding agent work, and the sign-in that connects the two. Each step links to the document with the details; at the end, `by guide` takes over and explains how to use the farm.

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

## 4. Sign in

On the machine from step 3, run:

```bash
by login boardyard.local
```

It prints a code and the page `http://boardyard.local/authorize`; press Enter to open the page in the browser, or open it on any device. Sign in to the web UI if it asks, enter the code, check that the machine named is yours, and click **Authorize**. `by` saves the farm's address and the new token in `~/.config/boardyard/config.toml`, readable only by you, where every later `by` command finds them ([`by login`](../features/cli-user.md#sign-in-with-by-login)). Signing in again later on the same machine replaces the token and keeps its leases; `by logout` revokes it.

Until this is done, every `by` command that needs the farm stops with:

```text
by: by has no token for the farm at http://boardyard.local, and the farm answers only with one.
hint: Run: by login (an agent asks its user to). In CI, set BOARDYARD_TOKEN to a token from the farm's web UI (Tokens).
```

`by` saves the farm's ID with the token, and later sends the token to another address only when the server there proves it is the same farm, so `by boards --server 192.168.1.20` works for a farm you signed in to as `boardyard.local` ([which farm a token belongs to](../features/cli-user.md#which-farm-a-token-belongs-to)). If `.local` names do not resolve on this machine, give `by login` the farm's IP address. Behind a reverse proxy, list the proxy in `BOARDYARD_TRUSTED_PROXY` on the farm, so the Authorize page shows the machine's address and not the proxy's ([authentication](../features/auth-user.md)).

For CI, or a machine where nobody can open the page: in the web UI, open **Tokens** and click **New token**, enter a name, for example `ci-runner`, and click **Create token**. The dialog shows the token once and a command that writes the same file; on Windows, or in CI, set `BOARDYARD_SERVER` and `BOARDYARD_TOKEN` instead ([agent tokens](../features/auth-user.md#agent-tokens)).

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
