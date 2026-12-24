# Web UI

The farm's web app, for the owner: open it in a browser on the home network to create the owner account, sign in, and run the farm. It shows the hub's slots and the boards in them, each board's details, health and live serial output, the queue, every lease with its serial log, the agent tokens, and the settings, and it offers the owner's actions on them (identify, force release, the pool, cleanups, tokens). It updates itself over a live connection and says when that connection is down, so what it shows is never out of date without a warning. Agents never use it; they use [tokens](auth-user.md#agent-tokens) and [the `by` CLI](cli-user.md).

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

**Create account** creates the account and signs this browser in, then opens the boards page. Below the form, `Moving a farm? Restore from a backup instead.` opens **Restore from a backup**, which takes a backup file of another install, shows what it will write, and on **Restore** brings that install's account, settings, boards and tokens; the browser then goes to sign-in with `Backup restored.` and `Sign in as <email>.` ([backup](backup-user.md#restoring-a-new-install)). There is only one account: once it exists, the screen sends every visit to sign-in, and the server refuses a second account ([first run](auth-user.md#first-run-creating-the-owner-account)).

## Signing in and out

**Sign in** takes the owner's email and password. A wrong email or password shows `Invalid email or password` with the hint `Check the email and password; boardyard admin reset-password sets a new password on the server.`; after five failures in a minute the server refuses sign-in for the rest of the minute and the screen shows its message ([signing in](auth-user.md#signing-in)). A forgotten password is reset on the server with `boardyard admin reset-password` ([the admin CLI](admin-cli-user.md#resetting-the-owners-password)).

**Sign out** in the header ends the session and returns to the sign-in screen. A session that ends elsewhere sends every open page of it to the sign-in screen: at once when it is signed out in another tab or the password is reset, within a minute when its 30 days run out.

## The layout

Every signed-in page has a header with:

- **boardyard**, which returns to the Boards page, and the navigation: **Boards**, **Queue**, **Sessions**, **Tokens**, **Settings**, the views of the spec's UI table; a board's own page opens from the board;
- the connection badge (below);
- the theme switch ([The theme](#the-theme), below);
- the notification icon, with the number of unread notifications on it (`99+` above 99), which opens the list of notifications ([Notifications](#notifications), below);
- the owner's email and **Sign out**.

The header fits the width of the screen. On a narrower window the email is left out first (below 1280 px), then the words of **Sign out**, which stays as its icon (below 1024 px). On a phone or another screen narrower than 768 px the header keeps **boardyard**, the connection badge, the notification icon and a menu button (☰); the menu opens under the header with the navigation, the email, the theme switch and **Sign out**, and closes when another page opens, on the button (✕) or on Escape. The current page is marked in the navigation by darker, heavier text, and in the menu also by a grey background.

Every page fits the width of a phone, without zooming out or scrolling sideways. Below 768 px the lists of the Queue, Sessions and Tokens pages, **Power per slot** in Settings and **Recent leases** on a board's page show each row as a card: each value under the name of its column on the left, and the row's button (**Remove**, **Revoke**, **Check again**, **Download log**) on a line of its own at the bottom. Sessions has no such button: **End** stays under the state in **Ended**, and **Log** beside each board in **Boards and logs**. A board's interfaces stay a table, which scrolls sideways inside **Details**. From 768 px the lists are tables again.

An address that is no page shows `Page not found` with **Back to the boards**.

### The theme

The theme switch in the header has three buttons: **Light** (a sun), **Dark** (a moon) and **Auto** (a screen), which follows the light or dark setting of the system and changes with it while the page is open; the pressed one is the current choice. Auto is the default. The browser remembers the choice, for every tab of the same address, so a page opened later starts in it without first showing the other theme; a choice made in one tab reaches the other open tabs at once. The account screens (first run, sign in) have no switch but show the last choice, and with Auto follow the system the same way.

## Boards

The start page (`/`) draws each hub plugged in now as its slots, one card per port in port order, under a heading such as `Hub 1-1 (1a86:8091), 7 slots`. A card names its port (`Port 3`) and slot ID (`1-1:3`), with the board's status badge in its top right corner when the port holds a board's first interface. Every card has a **Power** row, whether the slot can cut power: `unverified` until the farm has tested it, `not available` when switching its port off does not cut the board's power (every slot of the UH720), `per port` when it does, `ganged` when it cuts other ports too ([power control](power-user.md#which-slots-can-cut-power)); the row is above a board's quick actions, or at the bottom of a card without them. A board shows `probing` for the few seconds its slot is tested. Below the header a card shows:

- the board plugged into the port: its ID (a link to [its page](#a-board)), its chip (or family), its tags, the reason it cannot be leased when there is one (for example `eFuse changed after a lease`), **Holder** (the token or `owner` that leases it, with the lease's label and the lease mode unless it is `normal` in parentheses, `laptop-claude (uart-tout-c6)` or `laptop-claude (soak, long)`, and the time left before the deadline its activity cannot move, the `maxDuration` limit of a normal lease or the end of a long one, `ends in 1:42:07 at most`, or `no deadline` for a hold; the lease ends sooner when its agent stays idle for its idle timeout, a deadline the agent's activity keeps moving and the page does not count down) and **Queue** (tickets waiting for it);
- `A second interface of <board>.` when the port holds the second USB connection of a board shown in another port (a DevKit with both sockets plugged in);
- `Empty` when nothing is plugged in, with `Last: <board> (offline)` when a board was in it last.

Each board card has its quick actions, as buttons that fit one row, smaller once the grid has more than one column: **Identify** (for a free ESP board, see [identify](#identify-and-the-unplug-check)), **Exclude from pool** or **Return to pool**, and **Force release** for a leased board. The cards of a row are as tall as the tallest, and each keeps its holder, queue, power and quick actions at its bottom, so they line up across the row even when one board has tags or a reason the others lack. Simulated boards, which have no slot, follow under **Simulated boards**, as cards headed by the board's ID and chip, with the badge in the same corner and no **Power** row, and a board whose slot is not drawn follows under **Boards outside the slots shown**. A hub moved to another USB socket of the computer gets a new path, so it shows once, at its new path: the slots of its old path are not drawn, and an offline board last seen there moves to that section. A port that leads to another hub is not drawn either. A hub with a board in it shows as soon as the board does; a hub with no board in it shows or goes away the next time the page reads the farm again (a reload, the event socket reconnecting, or an event that makes it read the farm, such as a lease ending).

Every status has a badge: `free` is green; `leased` blue; a board between states (`cleaning`, `probing`, `power_cycling`, `unidentified`) amber; the four that need the owner (`error`, `tainted`, `unreachable` and `offline`) red with a warning sign; the others (`disabled`, `powered_off`) grey. A board's card has a border of the same colour; a red card is also tinted red and a grey one grey, and a blue or amber card, whose board is busy, pulses slowly, unless the system asks for reduced motion. The card of an empty slot, or of the second interface of a board shown elsewhere, has no badge and keeps a dashed grey border. A card changes as soon as the board does, the holder a fraction of a second after the status. With no hub and no board at all the page says `No boards yet. Plug a board into the hub and it shows here.`

## A board

`/boards/<id>` shows one board: its ID, chip, status badge and the reason it cannot be leased, then these sections.

- **Lease**: the holder, lease ID, **Label** (the lease's label, only when it has one), mode, since when, **Ends in** (the time left before the deadline activity cannot move, as on the Boards page) and **Idle deadline** (the time the lease ends without activity, as the page last read it; the agent's activity moves it later without telling the page), with **Force release**; `No lease.` otherwise. A manual hold shows the mode `manual hold` and its note. The hold buttons depend on the lease ([holds](leases-user.md), "Hold a board for yourself"):
  - no lease: **Hold for me**, which asks for an optional note (`on my desk`) and keeps the board for you, with no deadline, until you release it; it is greyed out, with the reason as its tooltip, for a board being cleaned, probed or power-cycled, or one in `error`, `unreachable` or `tainted`;
  - your hold: **Release hold**, after confirmation; the board is cleaned and returns to the pool;
  - an agent's lease: **Force release and hold** (after confirmation, the agent's lease ends `revoked_by_user` and the board goes straight to you; when that lease holds other boards, the dialog names them, since it ends on them too) and **Queue for this board**, an ordinary ticket behind the agents already waiting; a toast gives its position. When it is granted you get an ordinary lease, which ends after its idle timeout unless you hold the board: **Hold for me** on a board under your own lease turns it into a hold.
- **Actions**: **Identify**, **Exclude from pool** or **Return to pool**, **Retry** for a board in `error` or `unreachable` (it probes the board again and cleans it), **Re-baseline** for a `tainted` board (the eFuses as they are become its baseline, then it is cleaned; only once you know why they changed), and **Cleanup by hand**: choose **The board's cleanup setting**, **Full: erase and idle firmware**, **Reset only (power cycle)** or **Idle firmware**, then **Run cleanup**. A cleanup runs only on a board without a lease; the board shows `cleaning`, then `free`, or `error` when a step fails ([cleanup](cleanup-user.md)).
- **Where it is**: the hub and port (`Hub 1-1 (1a86:8091), port 5 (1-1:5).`), the hub's ports with this board's port outlined, and the [unplug check](#identify-and-the-unplug-check).
- **Serial preview**: what the board prints, live ([below](#the-serial-preview)).
- **Settings**: the board's settings ([board settings](boards-user.md#board-settings)), with **Save settings**, which sends only what changed (`Nothing changed.` when nothing did):
  - **Tags**, separated by spaces or commas; a word that is not a tag is refused before anything is sent, for example `BME280 is not a tag: lowercase letters, digits and @._:/+-, e.g. bme280@i2c.`;
  - **Note**;
  - **Cleanup after a lease**: **Full: erase and idle firmware** or **Reset only**;
  - **LED for identify**: **auto**, **none**, **a plain LED on GPIO…** or **a WS2812 on GPIO…** with the pin number; below it, the pins `auto` drives on this chip (`auto drives GPIO8 on this chip.`), or that the board runs no idle firmware. A pin the server refuses (a flash, PSRAM, USB or UART0 pin) shows its reason in a toast, and nothing is saved;
  - **Protection against permanent damage**, with what on and off mean; greyed out while the board is leased (not held); until the cleanup after a lease has run, saving a change of it is refused with a toast;
  - **Don't power off**, greyed out on a slot that cannot cut power.

  For a board with a weak fingerprint it says that the settings stay with its slot. The pool is the **Exclude from pool** button of **Actions**.
- **Details**: family, chip, fingerprint, flash size, whether it is recoverable (it has a UART bridge), its capabilities, eFuse protection, tags, note, and its interfaces (type, slot, USB ID, serial number, device, or `absent`).
- **Odometer**: first seen, leases, hours leased and powered, flash writes, erase cycles, cleanups, resets, power cycles and failures by kind; for a board with a weak fingerprint it says the counts stay with the slot.
- **Flash health**: the estimated wear the farm caused (a lower bound: writes through the tunnel are not counted), the last verify, the last self-test (flash, and PSRAM when the idle firmware found some) and the last flash test, each `passed` or `failed` with its time, or `never`; and **Flash test**, the deep test on demand for an ESP board without a lease: it writes, reads back and erases the flash ranges the farm uses and flashes the idle firmware again, which takes from seconds to a few minutes (18 s on an ESP32-C3 with 4 MB). A toast says whether it passed; a failed test leaves the board in `error` (`flash_worn`).
- **Recent leases**: the board's last 20 leases with owner, mode, start, end and end reason, each with **Download log**.

Tags, note and eFuse protection are also shown under **Details**.

### Identify and the unplug check

**Identify** makes a free ESP board running the idle firmware blink its LED for 60 seconds. The button turns into `Blinking, 0:42 left` with **Stop blinking**, which stops it; when the minute is over, or the board is leased or cleaned, it turns back by itself. A board that cannot blink (simulated, not an ESP board, not free) has the button greyed out with the reason; the server refuses a board without the idle firmware or with its LED set to `none`, and its message names the slot.

For a board that cannot blink, **Where it is** gives its port on the hub, and **Unplug check** confirms it: press it, then unplug the board you suspect. The moment this board's device disappears its port lights up green, and the page says `<board> disappeared from port 5: the board you unplugged is this one. Plug it back in the same port.` If you unplug another board, nothing lights up; **Cancel** ends the check.

### The serial preview

The preview is a log, not a terminal: one row per line with the time the Raspberry Pi read its first byte (`10:00:01.234`, in your browser's time zone), and the board's text with its ANSI colours (ESP-IDF's green `I`, yellow `W` and red `E` lines) shown as colours, never as escape characters. A progress line that the board redraws with a carriage return (esptool's `Writing at 0x…`) stays one row and updates in place. Only the rows in view are drawn, so a long log stays fast; the preview keeps the last 10 000 lines, and **Clear** empties it.

- It follows the newest line. Scroll up and it stops following, while new lines keep arriving below; a button says how many arrived (`5 new lines, resume autoscroll`) and takes you back. Scrolling back to the bottom resumes it too.
- **Search** shows only the lines that contain the text, in any case, with each match marked and a count (`2 of 4 lines`).
- Select rows to copy them (the times are left out of a selection), or **Copy** for every row shown, times included.
- The line above it says where the text comes from: `Live: the board's output during its lease.`, `Live: the board's output, read from its port while it is not leased.` (a free board shows its idle heartbeat once a second), or why there is none for now: `Waiting: a cleanup, a probe, a power cycle, a check or identify is using the board's port.`, `A simulated board's simulator runs only during a lease or a cleanup.`, `Paused while the board blinks for identify: opening its port could end the blink.`

While an agent flashes the board through its tunnel, the preview shows esptool's binary protocol as unreadable characters; that is expected. It sends nothing to the board and never keeps a lease alive ([the serial preview](serial-logs-user.md)). A board that is not plugged in or does not answer (`offline`, `unreachable`) shows a placeholder instead: `The board is not plugged in, so there is nothing to show.` or `The board does not answer on its port. Retry it once its firmware lets the farm reach it again.` The preview starts with what the board prints from the moment the page opens; the earlier output is in the lease's log.

## Queue

`/queue` lists the tickets waiting for a board, grouped by what they ask for (`esp32c6 #psram`, `board c6-a1b2c3`, `any board`, one part per board of a multi-board ticket), each with its position in the queue, its token, its label, how long it has waited, its state (`waiting`, `starving`, `allocating`) and when its next heartbeat is due. **Remove** asks first, then takes the ticket out of the queue; the agent learns that the owner cancelled it. With no ticket it says `No ticket waits: every request got a board at once.` A new ticket appears as soon as it joins the queue.

## Sessions

`/sessions` lists the newest 200 leases of every token: the active ones first, then the ended ones, each newest first, with owner, mode, label, start, end (or, while active, the time left before the deadline activity cannot move) and the end reason with its detail (`revoked_by_user (force_release)`). Each board of a lease has **Log**, which downloads that board's serial log of the lease as a text file named `<lease>-<board>.log`, ended leases included, as long as the logs are kept ([Settings](#settings)). Each line of the file is the time, `rx` (from the board) or `tx` (toward it), and the text, separated by tabs; markers such as a reset or a baud change are written `--` and the marker in brackets. A download reads at most 512 MiB of log data; a longer log ends with a line saying where the download stopped, and a message says so. Downloading never keeps a lease alive.

Long leases ([leases, tickets and the queue](leases-user.md), "Long leases") stand out: their row is tinted amber and their mode is a **long** badge. While active, the end column shows their `until` in the browser's time zone and the time left (`active, until Dec 5, 2026, 8:00:00 AM (in 3:12:00)`), and **End** ends one now, after a confirmation that says what happens: the lease ends `revoked_by_user` instead of at its until, its boards are cleaned, and its logs are kept.

## Tokens

`/tokens` lists every agent token: name, its first characters (`by_abc…`), when it was created, its last use and the address it came from, when it expires (or `never`), and how many active leases it holds.

**New token** opens a dialog: the client name (the agent's name on the farm, 1 to 32 letters, digits and `._-`, starting with a letter or digit; anything else is refused with the rule before anything is sent) and, with **The token expires**, the date and time it stops working, which must be in the future. **Create token** then shows the token once, with **Copy**, and the command that saves it for `by` on the agent's computer, with **Copy the command** ([agent tokens](auth-user.md#agent-tokens)). The dialog has no close button and Escape does nothing until you tick **I have saved the token**; then **Close** closes it, and the token is never shown again.

**Revoke** says what it will do, `It ends 2 active leases` (or `It has no active lease.`), and revokes only on its confirm button: the token stops working at once, its leases end `revoked_by_user`, its waiting tickets are cancelled, and a message says how many of each.

## Signing in by

`/authorize` is where you approve a client that signs in through the browser ([signing in a client through the browser](auth-user.md#signing-in-a-client-through-the-browser)). The page is not in the menu; the client names it. Without a session it sends you to sign in first and comes back.

1. **Code from the terminal**: type the code the client shows, such as `WDJB-MJHT`; case and the dash do not matter. **Continue** looks it up. A code the farm does not know shows `No sign-in request has this code.`, and after five wrong codes in a minute the page refuses for the rest of the minute.
2. The request: check that the terminal shows the same code. The page lists what the farm checked, the **Address** the request came from (with a note when it carried proxy headers that were ignored), when it was **Asked at**, and how long it **Expires in**, and, under "The client says, and the farm cannot check", the **Machine**, **Platform** and **by version**.
   - A new client: **Token name**, filled with `by-` and the machine's name; the same rules as for **New token**.
   - A client that already has a token on this farm: `Replaces the token by-laptop, with 1 active lease, which stays with the new token.` The new token keeps the name, so there is no name to enter. Below it, where the farm last saw that token used before this sign-in, for example `The farm last saw it used from 192.168.1.20, 3 min ago.`; in red, with `not the address this sign-in comes from: approve only if you know why.`, when the address differs, since someone with a stolen token could ask to replace it. It is a hint, not proof: whoever holds the token can use it once from their own address first.
   - **The token expires** sets an expiry, as for **New token**. For a replacing sign-in it starts with the replaced token's expiry, ticked when it had one; untick it for none. When that date is less than a week away, the page says `The replaced token expires in 2 d, and the new one keeps that date: set a later one to renew it.` It goes once you pick another date.
3. **Authorize** approves and **Deny** refuses. The page then says `Authorized. Go back to the terminal: by finishes signing in there.` or `Denied. The terminal says so and gets no token.` A taken name or an expiry the farm refuses shows its error, and you can correct it and try again.

A code that has expired shows `This code expired. Run by login again for a new one.`, and one decided already says so; **Enter another code** starts over.

## Notifications

The farm stores a notification when something needs the owner: a board in `error` or `tainted`, an `unreachable` board, with what to do for its interface (`hold BOOT and press reset on it` on native USB; on a UART bridge, release EN and GPIO0, then retry the board), a flash health warning or a worn-out flash, a lease that ended because its board was unplugged, replaced, failed or did not come back after a power cycle (one item for the lease, not a second one for the board's `error`), a long lease that expired or lost its board, a clock that did not synchronize, a full disk or a hot Raspberry Pi (the thresholds are in **Settings**, **Host health**), and a new boardyard release. For example `c6-a1b2c3: tainted, eFuse changed after a lease`.

The icon opens the list, newest first, 50 at a time: **Show more** reads 50 more. Each item shows its level (an error, warning or info icon), its text and when it happened. When the same thing happens again to the same board (or the host) within an hour of the last time, and you have not read it yet, the item counts it instead of adding another, e.g. `×3`, and shows the last time. An unread item is in bold with a dot.

Clicking an item marks it read, which lowers the number on the icon, and opens what it is about: the board's page, the **Sessions** page for a lease without a board, or the release page on GitHub for a new version (only a page on `https://`). **Mark all read** sets the number to zero. Without any notification the list says `No notifications.`. The number and the list follow the farm live, also when you read notifications in another tab or browser. Read notifications are kept 30 days after you read them; unread ones are kept until you read them.

## Settings

`/settings` is one page in sections.

- **Lease defaults**: **Longest lease** (`maxDuration`, seconds, up to 604 800, 7 days), **Ticket without a heartbeat** (`ticketTtl`, seconds, up to 3 600) and **Leases and tickets per token** (`leaseLimitPerToken`, 16 by default, up to 100; the agent sessions that share a token share its limit) and **Multi-board ticket starves after** (`starvationTimeout`, seconds, up to 86 400, a day: a ticket for several boards that has waited this long gets the free boards it can use reserved for it). Each shows its value in words (`7200` is `2 h`); a value that is not a whole number from 1 to its maximum is refused under its field with `A whole number from 1 to <maximum>.` before anything is sent. **Save** sends the values that changed.
- **Long leases**: **Longest long lease** (`longLeaseMaxDuration`, seconds, up to 2 592 000, 30 days: a long lease's until may be at most this long after its grant, extensions included) and **Long leases per chip** (`longLeaseLimitPerChip`, up to 100 boards: a long request over it is refused with `long_lease_limit` instead of waiting). Leave **Long leases per chip** empty for no limit, the default; the field then shows `no limit`. Values are checked like the lease defaults, with `A whole number from 1 to <maximum>, or empty for no limit.` for the cap, and **Save** sends what changed.
- **Power per slot**: each slot of the hubs plugged in now, with its backend, verdict (`unverified`, `not available`, `per port`, `ganged`) and state, and the board in it. **Check again** tests the slot once more ([power control](power-user.md#which-slots-can-cut-power)): it switches the port off for 2 s under the free board in it, which needs the idle firmware; the button is greyed out on an empty slot, and the toast `Testing the power of slot <slot>.` says the test started. The verdict changes when it ends. A refusal (no board that can be tested, a server without uhubctl) shows in a toast.
- **Session logs**: how much the session logs use and how much of the data partition is free, the two retention limits, **Keep logs for (days)** and **At most (MiB in total)**, and **One long lease's board log (MiB)**, the cap of a board's log in a long lease, with **Save**, which sends only the limits you changed. The logs of ended leases are deleted, the longest ended first, once they are older than the age limit, and while all logs together pass the size limit or the disk runs low. A board's log in a long lease that passes its own cap loses its oldest 16 MiB segments, except the first.

- **Host health**: how full the data partition is (`The data partition is 42.1% full (…) free of …`) and the Raspberry Pi's temperature (`The host has no temperature sensor.` where there is none), read when the page opens. **Notify when the disk is (% full)** (50 to 99, 90 by default) and **Notify when the host is (°C)** (40 to 100, 80 by default) set when a notification is stored; it is stored again only after the value fell 5 below the threshold. **Check GitHub once a day for a new release** (on by default) turns the version check on or off; under it, `The newest release is <version> (checked <time>).`, `The last check found no release (checked <time>).`, or `No version check has answered yet.`. A threshold out of its bounds is refused with `Disk: A whole number from 50 to 99.` and `Temperature: A whole number from 40 to 100.` (both when both are wrong) before anything is sent. **Save** sends what changed.
- **Backup**: **Export** saves the farm's backup file, `boardyard-backup-<date>T<time>.json`; **Import** takes a backup file, lists what importing it would change and what it leaves out, and imports it on **Import** or forgets it on **Cancel**. A file that is not JSON, not a backup, or from a newer version is refused under the file field. After an import, **Last import** lists what it changed. What the file holds and how an import merges are in [the backup document](backup-user.md).

## Live updates and the connection badge

The badge in the header says whether the page is current:

| Badge | Meaning |
|---|---|
| `Connecting` | The page just opened its live connection. |
| `Live` (green) | Changes on the farm show as they happen. |
| `Reconnecting` (amber) | The connection dropped less than 10 seconds ago; the page is reconnecting, and the last few seconds' changes may be missing until it is back. |
| `Stale` (red) | No connection for more than 10 seconds, or the session ended. |

While `Stale`, a red bar under the header says `No live connection to the server since <time>. What you see may be out of date; boardyard keeps trying to reconnect and reloads the data when it does.` The page keeps trying, with at most 10 seconds between attempts; when the connection is back the badge turns `Live` and the page reads its data again, so whatever happened meanwhile shows.

Boards, a board's page, Queue, Sessions and the power of the slots follow the farm live. The notification icon follows the farm live too. Tokens, the session log usage and the host's readings are read each time their page opens, since an agent's request (a token's last use) and a board's output (the logs' size) send no event; open the page again to read them anew. The serial preview has a connection of its own: when it drops, the line above the preview says `Reconnecting…` and the preview goes on, missing what the board printed meanwhile. After about 18 seconds without a connection it stops with `The preview stopped: the server refused it or did not answer.` and **Retry**.

## When something fails

- Data that cannot be loaded is replaced by the error (a whole page when the server cannot even say whether you are signed in, for example while it restarts), in red, with the server's message and hint and a **Retry** button that tries again, for example `The boardyard server did not answer.` with `Check that the server is running and this computer can reach it, then try again.` Data that was already shown stays under the error.
- While data loads, grey placeholders stand in for it.
- An action that fails shows a message in the bottom right corner with the server's message and hint; it closes after 8 seconds or with its close button. The account screens and the new token dialog show their errors in the form instead. An action that succeeds and has no visible effect of its own (a saved setting, a revoked token, a copied token) says so the same way.
- Every action that cannot be undone (force release, remove a ticket, revoke a token, a cleanup, re-baseline, the flash test) opens a dialog that says what will happen; it runs only on the dialog's red button, and **Cancel** or Escape leaves everything as it was.

## See also

- [Authentication](auth-user.md): the account, sessions and tokens.
- [Boards](boards-user.md), [cleanup](cleanup-user.md), [leases and the queue](leases-user.md) and [serial logs](serial-logs-user.md): what the actions and views of this app do on the farm.
- [The server](server-user.md): starting it and the port it serves on.
- [Web UI: technical](web-ui-technical.md)
