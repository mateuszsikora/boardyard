# API

The boardyard server's HTTP API: JSON under `/api/v1`, plus `/api/version` and `/healthz`. The `farm` CLI and the MCP server are built on it; you can also call it with any HTTP client. This milestone (M1) has no authentication, so no request needs a token ([authentication](auth-user.md)).

## What the server answers today

| Request | Answer |
|---|---|
| `GET /healthz` | `{"status":"ok"}` while the server is up. |
| `GET /api/version` | The server version and the client versions it supports, for example `{"server":"0.0.0","apis":["v1"],"clients":{"min":"0.0.0","below":"0.1.0-0"}}`: a client from `min` (inclusive) to `below` (exclusive) works with this server. |
| `GET /api/v1/boards` | `{"boards":[…]}`: every board the farm knows, present or not, ordered by ID, with its status, why it cannot be granted now (`unavailableReason`), slot, interfaces, capabilities, tags, holder (the lease on it), queue length and flash health. |
| `GET /api/v1/openapi.json` | The OpenAPI 3.1 document of every route the server has; each operation's `x-boardyard-scope` says who may call it. The same document is in the repository as `packages/server/openapi.json`. |
| `GET /api/v1/status` | The owner's view: active leases of every mode and the number of waiting tickets. |
| `POST /api/v1/leases/<id>/force-release` | Ends a lease as the owner (reason `revoked_by_user`). |
| `GET /api/v1/settings`, `PATCH /api/v1/settings` | The lease settings; `PATCH` with for example `{"leaseLimitPerToken": 6}` changes them. |

The last three are owner operations: [`boardyard admin`](admin-cli-user.md) is the way to call them, and in M1 they are also open over HTTP. Leases, tickets, flashing, logs, the tunnel and events arrive with the next units of the plan; `GET /api/v1/openapi.json` always lists what is there.

For example:

```bash
curl http://boardyard.local/api/v1/boards
```

## Errors

Every error answer has the same body, with an HTTP status that fits the code:

```json
{"error":{"code":"not_found","message":"No route GET /api/v1/nope.","retryable":false,"hint":"GET /api/v1/openapi.json lists every route of this server."}}
```

`code` says what went wrong, `message` explains it, `retryable` says whether sending the same request again later may help, and `hint` says what to do. Some errors add `reason` (for `lease_ended`, why the lease ended) and `details`. A request that does not match its schema is `invalid_request` (400), with each problem in `details.issues` as `{"path": [...], "message": "..."}`, for example for `PATCH /api/v1/settings` with `{"ticketTtl": 0}`:

```json
{"error":{"code":"invalid_request","message":"ticketTtl: Too small: expected number to be >0","retryable":false,"hint":"Fix the fields named in details and send the request again.","details":{"target":"json","issues":[{"path":["ticketTtl"],"message":"Too small: expected number to be >0"}]}}}
```

A route that takes a body needs it as JSON with `content-type: application/json`; without the header, or with another type, the answer is `invalid_request` with `The request needs a JSON body, sent with content-type: application/json.` (`curl` needs `-H 'content-type: application/json'` with `-d`).

The table of every code, with its HTTP status and its `farm` exit code, is in [the API technical document](api-technical.md#failure-modes).

## See also

- [API contract: technical](api-technical.md)
- [Admin CLI](admin-cli-user.md)
- [Server](server-user.md)
