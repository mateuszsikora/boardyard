# Authentication

Who may call the boardyard server, and with which rights. This milestone (M1) has no authentication at all: accounts and agent tokens arrive with M2. An M1 server is for a development network only, and it does not start until you say that you accept this.

## Starting a server without authentication

Set `BOARDYARD_INSECURE_OPEN=1` in the server's environment, for example in the `environment:` of the compose file or on the command line:

```bash
BOARDYARD_INSECURE_OPEN=1 boardyard
```

Without it the server refuses to start, prints this and exits with code 1:

```text
boardyard: This boardyard server has no authentication yet (milestone M1, development only): every client that reaches it gets agent and owner access. Set BOARDYARD_INSECURE_OPEN=1 to run it anyway on a development network.
```

Only the value `1` turns it on. Any other value, `0` and `true` included, is refused with `boardyard: BOARDYARD_INSECURE_OPEN must be 1 or unset; got "<value>".`, so a setting meant to switch it off can never open the server. An empty value counts as unset.

## What every client can do in open mode

Every request, from any machine that reaches the server, is the same development caller:

- It needs no token: `farm`, `curl`, or a browser reach every route.
- Its leases belong to one token named `development`. All agents share it, so they also share its lease limit (4 leases plus waiting tickets by default; [`boardyard admin settings set leaseLimitPerToken <n>`](admin-cli-user.md#changing-the-lease-settings) changes it), and any agent can release any lease.
- It may also call the owner's operations over HTTP (the farm status, force release, the lease settings), which from M2 only the owner's browser session and `boardyard admin` may.

Every start logs a reminder on stderr:

```text
WARNING: Running without authentication (BOARDYARD_INSECURE_OPEN=1): every client that reaches http://0.0.0.0:80 has agent and owner access. Development only; do not expose this server.
```

`GET /healthz` and `GET /api/version` need no credentials in any milestone.

## The owner's commands

`boardyard admin`, run where the server runs, always acts as the owner, through a socket only the server's user can open. See [the admin CLI](admin-cli-user.md).

## See also

- [Authentication: technical](auth-technical.md)
- [Server: configuration](server-user.md)
