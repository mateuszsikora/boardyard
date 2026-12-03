# Web UI

The farm's web app, for the owner: open it in a browser on the home network to create the owner account, sign in, and watch the boards change as they are plugged in, leased and cleaned. It updates itself over a live connection and says when that connection is down, so what it shows is never out of date without a warning. This is the shell: the account screens, the layout and a list of boards. Agents never use it; they use [tokens](auth-user.md#agent-tokens) and [the `by` CLI](cli-user.md).

## Opening the web UI

Open `http://boardyard.local` (or `http://<host name or address of the Raspberry Pi>`, with `:<port>` when the server does not listen on port 80). The server serves the web UI on the same port as the API ([the server](server-user.md#starting-the-server)), and answers only to its own names ([the names the farm answers to](auth-user.md#the-names-the-farm-answers-to)).

Every page needs the owner signed in, except the two account screens. A visit without a session goes to:

- the account creation screen (`/setup`) while the owner account does not exist yet;
- the sign-in screen (`/login`) once it does. The address you asked for is kept (`/login?redirect=…`), and sign-in takes you there.

## Creating the owner account

On a fresh install every page shows **Create the owner account**. Fill in:

| Field | Required | Notes |
|---|---|---|
| Name (optional) | no | Up to 100 characters; `Owner` when left empty. |
| Email | yes | The address you sign in with. |
| Password | yes | 8 to 128 characters. |
| Repeat the password | yes | Must equal the password, else the screen says `The two passwords differ.` |

**Create account** creates the account and signs this browser in, then opens the boards page. There is only one account: once it exists, the screen sends every visit to sign-in, and the server refuses a second account ([first run](auth-user.md#first-run-creating-the-owner-account)).

## Signing in and out

**Sign in** takes the owner's email and password. A wrong email or password shows `Invalid email or password` with the hint `Check the email and password; boardyard admin reset-password sets a new password on the server.`; after five failures in a minute the server refuses sign-in for the rest of the minute and the screen shows its message ([signing in](auth-user.md#signing-in)). A forgotten password is reset on the server with `boardyard admin reset-password` ([the admin CLI](admin-cli-user.md#resetting-the-owners-password)).

**Sign out** in the header ends the session and returns to the sign-in screen. A session that ends elsewhere sends every open page of it to the sign-in screen: at once when it is signed out in another tab or the password is reset, within a minute when its 30 days run out.

## The layout

Every signed-in page has a header with:

- **boardyard**, which returns to the boards page, and the navigation (**Boards**);
- the connection badge (below);
- the notification icon: it opens the list of notifications, which says `No notifications.` (the farm does not keep notifications yet);
- the owner's email and **Sign out**.

An address that is no page shows `Page not found` with **Back to the boards**.

## The boards page

The start page lists every board the farm knows, one row each: **Slot** (the hub socket, `–` for a simulated board), **Board** (its ID, e.g. `c3-2f0e35`), **Chip** (or the family for a board without one), **Status** (a badge; `error`, `tainted`, `unreachable` and `offline`, which need attention, are red, `free` is green, and a board between states, `cleaning`, `probing`, `power_cycling` or `unidentified`, is amber), **Holder** (the token or `owner` that leases it, `–` when free) and **Queue** (tickets waiting for it). A row changes as soon as the board does, the holder a fraction of a second after the status; there is nothing to reload. The one exception is **Queue**: the server sends no event when an agent joins the queue, so a new waiting ticket shows only when something else changes the list (a lease ends, a ticket is granted, expires or is cancelled) or the page is loaded again. With no board at all it says `No boards yet. Plug a board into the hub and it shows here.`

## Live updates and the connection badge

The badge in the header says whether the page is current:

| Badge | Meaning |
|---|---|
| `Connecting` | The page just opened its live connection. |
| `Live` (green) | Changes on the farm show as they happen. |
| `Reconnecting` (amber) | The connection dropped less than 10 seconds ago; the page is reconnecting, and the last few seconds' changes may be missing until it is back. |
| `Stale` (red) | No connection for more than 10 seconds, or the session ended. |

While `Stale`, a red bar under the header says `No live connection to the server since <time>. What you see may be out of date; boardyard keeps trying to reconnect and reloads the data when it does.` The page keeps trying, with at most 10 seconds between attempts; when the connection is back the badge turns `Live` and the page reads its data again, so whatever happened meanwhile shows.

## When something fails

- Data that cannot be loaded is replaced by the error (a whole page when the server cannot even say whether you are signed in, for example while it restarts), in red, with the server's message and hint and a **Retry** button that tries again, for example `The boardyard server did not answer.` with `Check that the server is running and this computer can reach it, then try again.` Data that was already shown stays under the error.
- While data loads, grey placeholders stand in for it.
- An action that fails shows a message in the bottom right corner with the server's message and hint; it closes after 8 seconds or with its close button. The account screens show their errors in the form instead.

## See also

- [Authentication](auth-user.md): the account, sessions and tokens.
- [The server](server-user.md): starting it and the port it serves on.
- [Web UI: technical](web-ui-technical.md)
