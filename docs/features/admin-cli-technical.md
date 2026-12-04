# Admin CLI: technical

How `boardyard admin` reaches the running server: the admin socket, a Unix socket in the data directory on which the server answers its owner routes as the owner, and the client in `src/admin/cli.ts` (plan U4, plan KTD23). Admin commands never write the database themselves: the server's in-memory state would not see such rows until a restart and could overwrite them, so every command goes through the HTTP app and the scheduler (plan KTD2).

## Data flow

| Module | What it holds |
|---|---|
| `src/admin/socket.ts` | `listenAdminSocket(path)`, `clearStaleSocket(path)`, `ADMIN_SOCKET_MODE` (`0o600`), `STARTING_MESSAGE`, and the `AdminSocket` type (`path`, `serve(fetch)`, `close()`). |
| `src/admin/cli.ts` | `runAdmin(args, io)`, `adminRequest`, `formatStatus`, `formatSettings`, `ADMIN_USAGE`, and the `AdminIo` type. |
| `src/admin/reset-password.ts` | `resetPassword`, `readNewPassword`, `resetPasswordInDatabase`, `formatReset`, `stdinSecretReader`, `TerminalLines`, and the `ReadSecret` and `ResetOutcome` types. |

### The socket

`startServer` ([the server technical document](server-technical.md#startup-and-shutdown)) binds the socket first, with `listenAdminSocket(config.adminSocket)` on `<dataDir>/admin.sock` (`ADMIN_SOCKET_FILE` in `src/config.ts`), before it opens the database. Once the lease engine runs, it builds a second app with `createApp({ resolve: adminSocketResolver, … })`, sharing the repository and lease engine with the HTTP app, and hands it to the socket with `serve(app.fetch)`. Every request on the socket then resolves to `ADMIN_SOCKET_PRINCIPAL`, the owner with `owner` scope only ([the auth technical document](auth-technical.md#principals)): the owner routes of the registry work, agent routes are `forbidden`, public routes answer.

`listenAdminSocket(path)`:

1. Creates the socket's directory (the data directory) when missing.
2. `clearStaleSocket(path)`: when something exists at the path, refuses when it is not a socket, refuses when a server accepts a connection on it (one server owns a data directory), and deletes it when the connection is refused (`ECONNREFUSED`), as a socket a killed server left behind. Any other connection error, such as `EACCES` on another user's socket, is thrown (`Cannot tell whether a server answers on <path> (<code>): <message>`), so a live socket is never deleted.
3. Creates a `node:http` server with `getRequestListener` from `@hono/node-server` and binds it with the process umask set to `0o177`, so the socket file is never created with wider permissions than `0600`; the umask is restored right after, and the mode is set to `0600` again with `chmod`. Nothing else runs in the process yet at this point of the startup (no database, no timers, no HTTP server), so the narrowed umask affects no other file. A bind that fails with `EADDRINUSE` (another server bound the path since step 2) is reported as `Another boardyard server answers on <path>; …`.
4. Until `serve(fetch)` is called, every request is answered 503 with `internal_error`, `retryable: true` and the message `The server is still starting; try again in a moment.` (`STARTING_MESSAGE`), for an admin command sent while the database is migrated.
5. `close()` stops accepting, ends open connections (`closeAllConnections`), and resolves once the server has closed; Node removes the socket file.

Binding the socket is the server's claim on the data directory: a second server fails in step 2 or 3, before it opens the database, so it never starts a lease engine on the first one's state. One window remains: two servers that start at the same moment over a socket file a killed server left can both find it stale; if the second deletes the file just after the first bound its own, both run. M1 accepts this, since it takes two starts within milliseconds of each other on one data directory ([the decision](../decisions/server.md#the-admin-socket-serves-owner-routes-only)).

Mode `0600` lets only the user the server runs as (root in the container) connect; the socket has no other authentication.

### The client

`runAdmin(args, { env, stdout, stderr, readSecret?, interactive? })` resolves to the exit code; `main` in `src/main.ts` runs it for `boardyard admin …`. It reads only `BOARDYARD_DATA_DIR` (`dataDirFrom` in `src/config.ts`, default `/data`) and connects to `<dataDir>/admin.sock`, and ignores the other variables.

`adminRequest(socketPath, method, path, schema, body?)` sends one HTTP request over the socket (`node:http` with `socketPath`, JSON body when given) and parses a 2xx answer with `schema` from `@boardyard/shared`. A non-2xx answer with the shared error body is rethrown as `BoardyardError.fromBody(body, status)`.

| Command | Request | Output |
|---|---|---|
| `status` | `GET /api/v1/status` (`getStatus`) | `formatStatus`: a summary line, then a table of the leases. |
| `lease release <id>` | `POST /api/v1/leases/<id>/force-release` (`forceReleaseLease`) | `Lease <id> ended (revoked_by_user); cleanup starts on <boards>.` When the answer is the registry's `doneAnswer` for the route (`lease_ended` with reason `revoked_by_user`: the owner had already ended it), the command succeeds with `Lease <id> had already been ended by the owner (revoked_by_user).` (with `--json`, `{"id": "<id>", "alreadyEnded": true, "ended": {"reason": "revoked_by_user"}}`), exit 0. |
| `settings` | `GET /api/v1/settings` (`getSettings`) | `formatSettings`: one `<name>  <value>` line per setting, `none` for a null `longLeaseLimitPerChip`. |
| `settings set <name> <value>` | `PATCH /api/v1/settings` (`updateSettings`) with `{ "<name>": <value> }`; `longLeaseLimitPerChip none` sends null | `formatSettings` of the answer. |
| `board retry <id>` | `POST /api/v1/boards/<id>/retry` (`retryBoard`) | `Board <id> is <status>: probing and cleanup started.` |
| `board rebaseline <id>` | `POST /api/v1/boards/<id>/rebaseline` (`rebaselineBoard`) | `Board <id> is <status>: new eFuse baseline and cleanup started.` |
| `board enable <id>` | `POST /api/v1/boards/<id>/enable` (`enableBoard`) | `Board <id> is in the pool (<status>).` |
| `board disable <id>` | `POST /api/v1/boards/<id>/disable` (`disableBoard`) | `Board <id> is excluded from the pool (<status>).` |
| `board clean <id> [--mode M]` | `POST /api/v1/boards/<id>/clean` (`cleanBoard`), with `{ "mode": M }` when given | `Board <id> is <status>: cleanup started.` |
| `board flash-test <id>` | `POST /api/v1/boards/<id>/flash-test` (`flashTestBoard`) | `Board <id> passed the deep flash test over <bytes> bytes; it is <status>.`, or `Board <id> failed the deep flash test: its flash looks worn out, and it is <status>.` with exit 6 (`board_error`). |
| `board identify <id> [--off] [--seconds N]` | `POST /api/v1/boards/<id>/identify` (`identifyBoard`) with `{ "on": !off, "seconds": N }` | `Board <id> is blinking (led=<led>) in slot <slot>.` or `Board <id> stopped blinking.` |
| `reset-password` | `POST /api/v1/admin/reset-password` (`resetPassword`) with `{ "password": … }`, or the database directly (below) | `Set a new password for <email>; <n> session(s) signed out.`, plus ` No server was running, so the database was changed directly.` when it was; with `--json`, `{ email, sessionsEnded, direct }`. |

`parseArgs` takes `--json`, `--off`, and `--seconds` and `--mode` with a value; `BOARD_ACTIONS` maps the five commands that answer a `Board` to their routes. An option is accepted only by the command it belongs to (`--mode` by `board clean`, `--off` and `--seconds` by `board identify`).

`--json` prints the parsed answer as two-space JSON instead, and an error as its error body (`{"error": {…}}`) on stdout, so a script reads one JSON document either way; the exit code is the same as without `--json`. The routes are described in [the API technical document](api-technical.md#owner-routes).

`formatStatus` prints `boardyard <server>: <n> active lease(s) (<n> normal, <n> long, <n> hold), <n> ticket(s) waiting.`, and, when there are leases, a blank line and a table with the columns `LEASE`, `MODE`, `STATE`, `OWNER` (`<kind> <name>`), `BOARDS` (comma-separated), `SINCE` (`createdAt`) and `ENDS`: `idle <idleExpiresAt>, max <hardExpiresAt>` for a normal lease (each part left out when null, `-` when both are), `until <until>` for a long one, `never` for a hold. Columns are padded to their widest cell and separated by two spaces.

### Reset password

`reset-password` (plan U22, KTD23) is the one admin command that may run while the server is down, because it touches the auth tables alone:

1. `readNewPassword(read, interactive)` reads the password with `io.readSecret("New password: ")` and checks it with `PasswordSchema` (8 to 128 characters); when `interactive`, it reads `Repeat it: ` too, and the two must be equal. `main` passes `stdinSecretReader(process.stdin, process.stderr)`, created only when the command asks: on a terminal it writes the prompt to stderr and reads a line in raw mode without echo through `TerminalLines`: Enter (`\r`, `\n` or `\r\n`) ends a line, Backspace deletes, Ctrl-C and Ctrl-D cancel with `Cancelled; nothing was changed.` (`cancelled()`, no hint line), bytes are decoded with a `StringDecoder`, so a character split between chunks stays whole, escape sequences (arrow keys) and other control characters are dropped, and lines typed or pasted ahead are kept for the next prompt, and `interactive` is `process.stdin.isTTY`; otherwise it reads the next line of stdin (`node:readline`). Without `readSecret`, the command is a usage error.
2. It sends the password to the server over the socket. The route, which serves the admin socket's principal alone, runs `resetOwnerPassword` and closes the WebSockets of every session ([the auth technical document](auth-technical.md#resetting-the-password)).
3. When no server answers (`server_unreachable` with `retryable` true: the socket is missing or refuses connections; permission denied is not retried), `resetPasswordInDatabase(dataDir, password)` opens `<dataDir>/boardyard.db` with `openSqlite`, without migrating it, checks that the `user` table exists, and runs `resetOwnerPassword` on it. No server runs, so no WebSocket is open.

## Interfaces

`ADMIN_USAGE` is the help text, printed on stdout for `--help`, `-h` and `help` (exit 0), and on stderr for no arguments (exit 2).

## Configuration

`BOARDYARD_DATA_DIR`, as for the server ([the server user document](server-user.md#configuration)). The socket's file name, `admin.sock`, is fixed.

## Failure modes

Every message goes to stderr as `boardyard admin: <message>`, followed by `hint: <hint>` when there is one (with `--json`, the error body goes to stdout instead). Errors of the client itself carry a code of the shared table, which sets their exit code and their `--json` body but is not printed in the text: `invalid_request` for usage errors, `server_unreachable` for a socket it cannot reach (with `retryable: false` for `EACCES`, which running again as the same user never fixes), `internal_error` for an answer it cannot read.

| Condition | Exit | Message |
|---|---|---|
| The server is still starting | 1 | `The server is still starting; try again in a moment. (internal_error)` |
| The server answers with an error | the code's exit code (`EXIT_CODES` in `@boardyard/shared`) | `<message> (<code>)`, the server's hint as the hint. For example `No lease <id>. (not_found)` (exit 1), `Lease <id> has already ended (<reason>). (lease_ended)` (exit 5) for a lease that ended other than by the owner. |
| Nothing listens on the socket (`ENOENT`, `ECONNREFUSED`) | 1 | `No boardyard server answers on <path> (<errno code>).`, hint `Admin commands go through the running server; start it, and check BOARDYARD_DATA_DIR.` |
| Permission denied (`EACCES`) | 1 | `Permission denied on <path>.`, hint `Run boardyard admin as the user the server runs as (root in the container).` |
| An answer that is not JSON, an error answer without the error body, or a 2xx answer that does not parse | 1 | `The server answered <status> with a body that is not JSON.`, `The server answered <status> without an error body.`, `The server's answer to <METHOD> <path> did not parse.` |
| Unknown command | 2 | `Unknown command: boardyard admin <words>`, hint `boardyard admin --help lists the commands.` |
| Unknown option | 2 | `Unknown option <option>.` |
| Unknown setting | 2 | `Unknown setting <name>; the settings are maxDuration, ticketTtl, leaseLimitPerToken, starvationTimeout, longLeaseMaxDuration, longLeaseLimitPerChip.` |
| A value that is not a positive whole number | 2 | `<name> must be a positive whole number; got <value>.`, or `longLeaseLimitPerChip must be a positive whole number or none; got <value>.` |
| `--seconds` or `--mode` without a value | 2 | `--seconds needs a value.`, `--mode needs a value.` |
| An option of another command | 2 | `--<name> is not an option of this command.` |
| `board` without a verb and a board ID | 2 | `Usage: boardyard admin board <retry\|rebaseline\|enable\|disable\|clean\|flash-test\|identify> <board id>` |
| Bad `--seconds` or `--mode`, or both `--off` and `--seconds` | 2 | `--seconds must be a whole number from 1 to 600; got <value>.`, `--mode must be full, reset or idle; got <value>.`, `--off takes no --seconds.` |
| A failed deep flash test | 6 | (stdout) `Board <id> failed the deep flash test: its flash looks worn out, and it is <status>.` |
| `reset-password`: a password outside 8 to 128 characters | 2 | `The password must be 8 to 128 characters long.`, hint `Run boardyard admin reset-password again with a longer password.` |
| `reset-password`: the two entries differ | 2 | `The two passwords differ; nothing was changed.`, hint `Run boardyard admin reset-password again.` |
| `reset-password`: no password on stdin, or no reader | 2 | `No password on stdin.`, `reset-password needs a terminal or a password on stdin.` |
| `reset-password`: no account yet | 1 | `No owner account exists yet. (not_found)`, hint `Create it with POST /api/v1/first-run (docs/features/auth-user.md, First run); a password reset needs an account.` |
| `reset-password` with no server: no database, or one never migrated to accounts | 1 | `No boardyard database at <path>. (not_found)`, `This database has no accounts yet. (not_found)` |

`listenAdminSocket` throws, and `startServer` rethrows as a `StartupError` (the server prints `boardyard: <message>` and exits 1 before it opens the database), when the path is not a socket (`<path> exists and is not a socket; move it away so the admin socket can be created there.`), when another server answers on it or binds it first (`Another boardyard server answers on <path>; stop it first, since one server owns a data directory.`), or when it cannot tell (`Cannot tell whether a server answers on <path> (<code>): <message>`).

## Tests

| Test file | What it covers |
|---|---|
| `packages/server/test/cleanup/admin.test.ts` | The `board` commands against a running server with the fake driver: identify `--seconds 30` and `--off`, identify refused on a leased board with exit 6 and the slot in the hint, the option errors, retry on an `error` board, and disable, enable, clean and flash-test. |
| `packages/server/test/admin/socket.test.ts` | The socket is `<dataDir>/admin.sock`, a socket, with mode `0600`; on a running server, a lease shows as `leased` with its holder in `GET /api/v1/boards`, `admin status` lists it, `admin lease release` ends it with `revoked_by_user` and detail `force_release` through the scheduler, and `GET /api/v1/boards` shows the board `free` without a holder once the cleanup settles, all without a restart; releasing it again succeeds with exit 0 (the registry's `doneAnswer`), and with `--json` prints the success shape with `alreadyEnded`; releasing a lease its agent released exits 5 with the server's message and hint, and with `--json` prints the error body on stdout; `admin settings set leaseLimitPerToken 1` makes the engine refuse a second lease with `lease_limit` at once, and `admin settings --json` prints the stored values; agent routes answer 403 on the socket; a socket file left by a process killed with `SIGKILL` is replaced, a second listener is refused while the first answers, and a regular file at the path is refused; the socket answers 503 `internal_error` with `STARTING_MESSAGE` until `serve`, then the app; a server whose socket path is already bound fails with a `StartupError` and creates no database, and a second server is refused while the first runs; the client reports a missing server with exit 1, and unknown commands, options, settings and values with exit 2, no arguments with the usage on stderr, and a usage error as JSON with `--json`; `formatStatus` for normal, long and hold leases and for an empty farm. `settings set longLeaseLimitPerChip` with a number and with `none`, and `none` refused for another setting. |
| `packages/server/test/admin/reset-password.test.ts` | Through a running server, `reset-password` asks twice on a terminal, sets the password (the old one fails to sign in, the new one works), signs out the session and closes its `/events` socket with 4401; with the server stopped, it changes the database directly (`--json` shows `direct: true`) and the restarted server accepts the new password; a short password and two that differ exit 2 and change nothing; no account, with the server running or not, and a data directory without a database exit 1; `TerminalLines` keeps a second pasted line for the next prompt, reads CR, LF and CRLF as one Enter, deletes with Backspace, drops escape sequences and control characters, and cancels on Ctrl-C and Ctrl-D; a cancelled prompt prints its message without a hint line and exits 2. |

Not covered: `EACCES` from a socket of another user (the tests run as one user); `stdinSecretReader` on a real terminal (its line handling, `TerminalLines`, is tested alone); two servers starting at the same moment; the umask being narrowed during the bind is not observable from a test, only the resulting mode.

## See also

- [Admin CLI](admin-cli-user.md), the user document.
- [The auth technical document](auth-technical.md): principals and scopes.
- [The API technical document](api-technical.md#owner-routes): the owner routes.

## Simulated boards

The three `sim` subcommands use the owner operations on the admin socket and validate responses against the definition schema. See [simulated boards](sim-boards-technical.md).
