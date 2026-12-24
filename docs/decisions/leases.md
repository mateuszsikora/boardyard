# Lease engine decisions

Decisions taken while building the lease engine (plan U9): the scheduler, the queue, the per-token limit and the lease lifetime. How the engine works is in [the leases technical document](../features/leases-technical.md).

## Events are stored in the transaction of the command that produced them

Status: decided

Plan KTD2 says commands persist and then publish events. The scheduler inserts each event into the `event` table inside the command's transaction and hands it to subscribers only after the commit, with the row's ID as the event's `id`. An event that a subscriber saw is therefore always in `GET /events?since=` (plan U11), and an event of a rolled-back command never existed. Plan U11 reads the same table instead of keeping a second store.

**Rejected:** publishing from memory and writing events in a later transaction, because a crash between the two would lose events that subscribers saw, and the cursor of `GET /events` would skip them.

## Lease-end listeners run before lease.ended, and the board enters cleaning in the same transaction

Status: decided

Ending a lease is one transaction: the lease row ends, its boards get `needs_cleanup` and `cleaning`. After the commit the engine runs, in order, the lease-end listeners (the tunnel layer closes the tunnels there), publishes `lease.ended` and `board.status` `cleaning`, and only then starts the cleanup; grants follow the cleanup. So no tunnel stays open after a subscriber hears that the lease ended, no cleanup touches a board with a tunnel open, and no ticket gets a board that was not cleaned (plan R5). A restart between the commit and the cleanup finds `needs_cleanup` set and cleans again (plan KTD20).

**Rejected:** closing tunnels inside the transaction, because a rollback would leave tunnels closed on a lease that did not end. **Rejected:** a separate transaction that moves the board to `cleaning` after the tunnels close, because it adds a state between the two that every reader would have to handle, for an order the effect queue already gives.

## The per-token limit counts queued tickets as well as leases

Status: decided

Plan U4 sets a per-principal limit on concurrent leases ([16 by default](#a-token-may-hold-16-leases-and-tickets-by-default-and-a-saved-limit-stays)) that the engine enforces. A request is refused with `lease_limit` when the token's active leases plus its queued tickets reach the limit, instead of counting leases alone. Every queued ticket may turn into a lease at any moment, so counting leases alone would let a token queue any number of tickets and exceed the limit as they are granted; refusing at grant time instead would leave a ticket waiting forever in a queue that shows it as next. A multi-item lease counts once, holds are not counted (plan U4), and the owner is not limited: the spec limits leases per token.

**Rejected:** counting leases only and skipping a token's tickets at grant time while it is at its limit, because such a ticket keeps its position without ever being served.

## A token may hold 16 leases and tickets by default, and a saved limit stays

Status: decided (#226)

`leaseLimitPerToken` is 16 by default; plan U4 had set 4. The agent sessions of one machine usually share a token, so they share the limit too: on a farm with five boards, four sessions with a lease each had a fifth refused although a board was free, and it could not even join the queue. The limit is there to stop an agent that requests leases in a loop, not to share the boards out: a lease of several boards counts once, and a forgotten normal lease ends after its `idleTimeout`. 16 is above the boards of a farm of 5 to 8 plus a few waiting sessions, and still stops a loop early. The cost is that one token can now hold every board of such a farm with leases of one board each, as an agent in a loop would, and with long leases until their `until`; an owner who minds sets `longLeaseLimitPerChip` or a lower limit. Because the leases that fill the limit may belong to other sessions, the hint of `lease_limit` tells the agent to release only leases it took, and the agent instructions name the limit.

The default applies where the `setting` table has no value. A farm whose owner saved a limit, 4 included, keeps it, because a stored 4 may be a choice and nothing tells it from the old default. A backup holds the settings in force, so one exported while the default was 4 brings 4 with it; the restore shows that row before it writes.

**Rejected:** a default that follows the number of boards, because it is harder to explain and changes as boards are plugged in, for no gain over a fixed number above the farm's size. **Rejected:** a migration that removes a stored 4, because it would undo an owner's choice. **Rejected:** letting `by acquire --wait` wait at the limit, because with 16 it is mostly an agent in a loop that gets there, and a quick refusal stops it.

## A lease granted at once is claimed by its request

Status: decided

Plan KTD11 says a granted lease must be claimed by the first call that names it, and until then ticket heartbeats keep it. A lease that `POST /leases` grants at once (201) has no ticket, and the answer to the request already carries it, so it is claimed when it is created (`claimed_at` = `created_at`). Its idle deadline runs from the request either way.

**Rejected:** leaving it unclaimed until the next call, because nothing but that call could keep it, so the distinction would change nothing except the stored `claimed_at`.

## Server-side operations freeze the idle deadline, like power cycles

Status: decided

The spec stops the idle counter while a lease is `power_cycling`. The engine also stops it while the lease is `busy` (a server-side flash, capture or reset, plan U13), and starts a full `idleTimeout` when either ends. An agent waiting on a long flash with capture makes no other call meanwhile, and losing the lease in the middle of its own operation would end it with the board in an unknown state. `maxDuration` keeps running, so a frozen lease still ends.

**Rejected:** a running idle counter during operations, because a capture longer than `idleTimeout` would end its own lease.

## Long leases are refused until plan U27

Status: decided

The shared lease request accepts `mode: long` with `until` (plan R10). Until plan U27 builds long leases (the cap, the `until` limit, `expired_until`, the clock-sync wait of plan KTD3), the engine refuses them with `invalid_request` rather than granting a lease that would behave like a normal one.

**Rejected:** treating a long request as normal, because the agent would lose the board after `idleTimeout` while believing it holds it until `until`.

## Who cancelled a ticket is stored on the ticket

Status: decided

A repeated `DELETE /tickets/:id` is answered `ticket_cancelled` with the reason that says who cancelled it (`client`, `owner`, `token_revoked`, `token_expired`), which the shared registry uses as its done answer. The `ticket` table had only `end_error_code`, so migration `0001_ticket_end_reason.sql` adds `end_reason`.

**Rejected:** reading the reason from the `ticket.cancelled` event, because events are pruned after 30 days while the ticket row stays.

## The owner uses owner operations on agents' leases, not agent ones

Status: decided

Every agent operation on a lease checks that the caller is its owner principal; the farm owner is a principal like any other there, so it gets `lease_not_owned` on a token's lease. It ends such a lease with `endLease(id, "revoked_by_user")` (force release, plan U25). This keeps one ownership rule for every agent route, and owner-only actions stay in the owner scope of plan KTD13.

**Rejected:** letting the owner call agent operations on every lease, because a UI action would then count as the agent's activity and keep its lease alive.

## Boards are assigned by bipartite matching, not by searching every arrangement

Status: decided

A lease or ticket of up to 8 items needs distinct boards that fit each item (plan R6). Whether such an assignment exists is a maximum bipartite matching, which Kuhn's algorithm answers in polynomial time; the preferred assignment is then built item by item, each item taking the most preferred board that still leaves a full matching for the rest. This gives the same boards an exhaustive search in preference order would, without its cost: a search over arrangements took seconds for 8 items over 12 to 14 boards when the last item could not be served, and one request would have stopped the event loop, every tunnel included.

**Rejected:** backtracking over boards in preference order, because its worst case grows with boards!/(boards − items)! and any token can trigger it.

## The queue is assigned as a whole, oldest ticket first

Status: decided

Plan KTD12 says "prefer recoverable" and "prefer powered-on" only choose among free boards and never make a ticket wait. When several boards are free at once (startup, a change of tags), granting tickets one by one with each one's preferred board could give an older `{chip: "esp32c6"}` ticket the only board a younger `{boardId: …}` ticket can use, although another board would do for the older one. The engine therefore serves a ticket when its items fit the free boards together with those of every older ticket served in the same pass, and assigns boards to all of them at once. FIFO is kept, because a ticket is only served if every older served ticket still fits.

**Rejected:** granting each ticket its preferred boards in turn, because a preference could then leave a younger ticket waiting.

## A board excluded from the pool counts as disabled, whatever its status

Status: decided

The `excluded` flag of `board_settings` and the `disabled` status can disagree, for example when the owner excludes a board under a lease: the board stays `leased` until the lease ends. The engine treats an excluded board as `disabled` in every status: it keeps no request waiting (plan KTD12), so a request only it matches gets `no_matching_board`, and a cleanup that ends successfully on it sets `disabled` instead of `free`. Since #27 `transitionBoard`, through which every status change from outside the engine goes, also turns `free` or `unidentified` into `disabled` for an excluded board without a cleanup due, so a board that comes back after an unplug or a restart, which the registry gives `free` (`returningStatus` does not read settings), shows `disabled` too.

**Rejected:** relying on board settings (plan U26) to keep the flag and the status in step, because the engine itself sets the status after a cleanup and would bring an excluded board back as `free`.

## A frozen idle deadline is stored as null

Status: decided

`setLeaseState` is a command, and freezing the idle deadline for an operation or a power cycle stores `idle_expires_at` as null; unfreezing stores the new deadline. A restart in the middle of a long operation would otherwise rebuild the deadline from before the freeze and end the lease at once. A normal lease found with a null `idle_expires_at` at startup gets a full `idleTimeout`, which is what the agent gets after any operation, and the interrupted operation itself is reported by restart recovery (plan U10). The lease state (`busy`, `power_cycling`) is not stored: restart recovery decides it again.

**Rejected:** keeping freezes in memory only, because the stored deadline would then be stale for as long as the operation runs.

## Board operations run one at a time per lease

Status: decided (#14)

Flash, reset and power actions refuse to start while the lease is not `active`, so an operation on one board of a multi-board lease (plan KTD22) answers `board_busy_operation` to an operation on another. The `busy` and `power_cycling` states belong to the lease: they freeze its idle deadline and make `acceptsTunnelInput` false for all of its tunnels, which is what keeps a tunnel from writing to a board the server is flashing. Running operations per board would need that state, and the tunnel gate, per lease item first.

The refusal names the operation and the board it runs on (#215), because an agent that flashes two boards of a lease in parallel otherwise takes its own board for stuck. What occupies the lease is kept in memory with its activities (`Occupation`, `packages/server/src/leases/occupation.ts`).

**Rejected:** one operation per board now, because the tunnel of a board under flash would then keep only the per-board reservation between it and the board, and multi-item leases only become usable end to end in plan U32, which can revisit this with the per-item state.

**Rejected:** reading it from the `operation` rows, because a tunnel reset, the capture after a power action, an upload still arriving and a board away from USB have no running row.

## An unreachable board's hint depends on its interface

Status: decided (#68)

`unavailableReason` gives an `unreachable` board that is `recoverable` (it has a UART bridge) its own message: release EN and GPIO0, or whatever holds them, then retry the board, with BOOT held during the reset only for a board without auto-reset. esptool puts such a board into download mode through DTR and RTS by itself, and many UART boards (a LOLIN32 on a CH340) have no BOOT button at all; on the Raspberry Pi a board held in reset came back with `retry` alone. A board on native USB only keeps "hold BOOT and press reset on it": firmware that turns USB off or crashes at boot cannot be reached by esptool, and BOOT is the only way into download mode. The flag is read from the board row, so the event and `GET /boards` agree, and the code stays `unreachable` for both. The flag stays true once the board has shown a UART interface, so a board with two ports that is now plugged in by its native USB port only gets the UART bridge's message although its cleanup ran over native USB; plugging in the UART port, or BOOT and reset, gets it back.

**Rejected:** a separate code for unreachable UART boards, because clients would have to learn a new code for the same status, and what differs is only the advice for people; choosing the message by whether a UART interface is present now, because `setBoardStatus` sees the board row and not the registry, and the case is a board with two ports plugged in by the wrong one; and naming `boardyard admin board retry` in the message, because agents read the same message (`by boards`) and cannot run admin commands, and the owner's documents name the command.

## Restart recovery holds only the absolute deadlines of restored leases for the clock

Status: decided (#17)

Plan KTD3 says absolute deadlines wait for clock sync after a restart. The engine starts with the restored leases' `hard_expires_at` unarmed and arms it once restart recovery trusts the clock, while idle and heartbeat deadlines get the 2 minute grace at once and are not held: they are short, the agent moves them, and a lagging clock only makes them later. A lease granted after the start keeps its `maxDuration` on the monotonic clock, so it ends on time whatever the clock does. The grace is applied in `engine.start` rather than after the device scan, because the scan awaits I/O and a deadline already past would fire during it. The grace is written only with a lease's other deadlines once the clock is synchronized, which is at once when the `synchronized` file already exists; a second restart computes it again either way, as the later of the stored deadline and now plus the grace.

**Rejected:** holding every restored deadline until the clock is trusted, because a lease nobody uses would then live up to 15 minutes after a restart. **Rejected:** applying the grace after the first scan, because timers already due fire while the scan runs.

## The clock-not-synchronized notification is a server.clock_unsynchronized event

Status: decided (#17)

Notifications are event rows with the `notification` flag (plan U28), so the "clock not synchronized" notification of plan KTD3 needs an event type. It is `server.clock_unsynchronized`, with no lease, ticket or board, so every token sees it, and with `waitedSeconds` and the message the server logs. It is stored on every start where the timesync directory exists and the file does not appear within 15 minutes, whether or not a lease was restored, because log timestamps and new deadlines shown in UTC are just as wrong. Since #78 its message says that restored deadlines may lag only when one waited for the clock; otherwise it says only that the times the server shows and stores may lag, because the deadlines this boot stored are armed exactly from their kernel anchor. Without the directory nothing is stored: the server cannot tell whether another NTP client synchronized the clock.

**Rejected:** a notification only when restored leases waited, because the owner would not learn about a farm without internet until a restart happened during a lease.

## Deadlines are written again when the clock synchronizes

Status: decided (#17)

A lease's UTC deadlines are written at the grant and with activity, from the wall clock of the moment. A lease granted before NTP synchronized the clock is stored with deadlines that lag by the coming NTP step: harmless in the same run, whose timers are monotonic, but the next restart would read them and end the lease early, the unsafe way plan KTD3 rules out. So restart recovery watches the clock on every start, and when the `synchronized` file appears, also after the 15 minute wait has ended, the engine writes every active lease's deadlines again from its monotonic ones (`persistDeadlines`). How restored leases are armed when the file appears after the wait is the next decision. Tickets are not rewritten: `last_heartbeat_at` stays the time of the heartbeat, and a ticket's one-minute TTL is within the restart grace anyway.

**Rejected:** writing deadlines as offsets on the server's own monotonic clock (`Clock.monotonic()`, `performance.now()`), because that clock starts again with each process, so on its own it cannot bridge a restart; the kernel's `CLOCK_MONOTONIC`, which runs from the boot and outlives the process, is the postponed variant below. **Rejected:** stopping the checks after the wait, because a farm whose internet comes back later would keep lagging rows. **Rejected:** arming every restored lease again from its stored `hard_expires_at` when the clock synchronizes after the wait, because a lease stored with the lagging clock would end early, at once after a long outage; the next decision arms again only the leases a synchronized clock stored. **Rejected:** writing a ticket's heartbeat deadline minus `ticketTtl` as its `last_heartbeat_at`, because the column would then hold a time in the future and move with a changed `ticketTtl`.

## A lease's maxDuration deadline carries a kernel boot ID and CLOCK_MONOTONIC anchor

Status: decided (#78)

A stored `hard_expires_at` is either from a synchronized clock before a power loss, and then it is the real time, or from a lagging clock, for example earlier in this boot before a container restart without internet, and then arming from it after the NTP step would end the lease early, which plan KTD3 rules out. The row alone cannot tell them apart, so until #78 a restored lease armed from the lagging clock after the 15 minute wait ran late by the step. Now the engine writes three more columns with `hard_expires_at` whenever it derives it from the monotonic deadline (at the grant and in `persistDeadlines`): `hard_expires_boot_id`, the kernel's boot ID (`/proc/sys/kernel/random/boot_id`, which the container shares with the host); `hard_expires_mono`, the deadline itself on the kernel's `CLOCK_MONOTONIC` (`process.hrtime`, which counts from the boot and outlives the process); and `hard_expires_synced`, whether restart recovery had seen the `synchronized` file. On a restart in the same boot the deadline is armed from `hard_expires_mono` at once, exact whatever the wall clock does, with no wait for the clock. From another boot it waits for the clock as before; when the clock synchronizes after the wait, a lease whose `hard_expires_synced` is set is armed again from its stored UTC time, and one stored with a lagging clock stays later by the step, never earlier. A deadline armed from the stored UTC time is not anchored again until the clock synchronizes, so a container restart before that waits for the clock again rather than anchoring a time that may be late. The idle deadline gets no anchor: the restart grace already keeps it from ending a lease early by a step.

**Rejected:** storing the anchor as the kernel's monotonic time of the write and the wall time of the write, because storing the deadline itself on the kernel's clock needs one column fewer and no arithmetic with a wall time that may lag. **Rejected:** writing the anchor when restored deadlines are armed from the lagging clock, because the next container restart would then arm a deadline later by the step from the anchor and lose the stored real time that the synchronization would have used. **Rejected:** anchoring `idle_expires_at` as well, because the restart grace already covers it and every activity write would carry the extra columns.

## Restart recovery grants the queue only after the first scan

Status: decided (#17)

The engine would grant waiting tickets from the stored board statuses in `start`, before the device scan. A board stored `free` that is no longer plugged in would then be leased, and its fresh lease ended `server_restart` with `board_missing`, which says the wrong thing and costs the ticket its place. Restart recovery starts the engine with grants held and releases them at the end of `checkBoards`, when `reconcile` has marked absent boards `offline`. The API does not listen before that, so no request is kept waiting.

**Rejected:** granting at once and accepting the rare misleading end, because the hold is one flag.

## A board missing after a restart goes offline before its lease ends

Status: decided (#17)

Restart recovery ends the lease of a board the first scan did not find with `server_restart`, as the spec says, and sets the board `offline` first, as the board registry does for an unplug. The lease's end then gives the board `needs_cleanup` without starting a cleanup that would wait for an absent interface, and the cleanup runs when the board comes back. A board whose slot its lease switched off (`lease_item.power_slot_id`) is not looked for: it is absent by the agent's choice, and power recovery restores or verifies it. The board and the lease end change in one command, so a failure cannot leave a lease on a board marked `offline`. The decision is made at once after the scan, without the 10 s re-enumeration window a running server gives a leased board: the board had the whole downtime to come back, and the API waits for recovery.

**Rejected:** ending the lease with the board still `leased`, because the end would move it to `cleaning` and its cleanup would fail on the missing board after its presence wait. **Rejected:** waiting `REENUMERATION_GRACE_MS` for boards with a native USB interface, because firmware that keeps re-enumerating for the whole restart would only delay the answer.

## Only the oldest starving ticket reserves boards, and nobody else gets them

Status: decided (#32)

Plan U32 says only the oldest starving ticket reserves freed resources. Each pass over the queue (`planQueue`) serves the tickets up to that ticket in queue order as before; when that ticket is not served, it reserves every free board it can use, for as many items as the boards allow (a maximum matching that keeps the boards it already reserved), and the younger tickets are served from what is left. A reserved board stays `free` with `ticket_item.reserved_board_id` set, and no request or ticket other than the reserving one gets it, older tickets included: an older ticket that could use the board would have been served when it freed, so this only matters after a restart or a lowered `starvationTimeout`, and one rule is simpler to read in the board list (`reserved`). When the reserving ticket is granted or leaves the queue, the next starving ticket takes its place in the same pass, so two starving tickets never split the boards both need.

**Rejected:** every starving ticket reserving boards, because two tickets for two boards each, with one board reserved by each, wait for each other forever. **Rejected:** reserving only boards freed after the ticket started starving, because a board already free when it starts would go to the next single request, which is the overtaking the reservation is for.

## starvationTimeout counts from the ticket's creation

Status: decided (#32)

A multi-item ticket starts starving `starvationTimeout` (default 300 s, a lease setting) after its `created_at`, armed as a monotonic timer when the ticket is created and again from `created_at` when the engine starts. After a restart the deadline is never later than a full `starvationTimeout` from the start: the Raspberry Pi has no RTC, so after a power loss the wall clock lags (by hours, from fake-hwclock) until NTP synchronizes it, and unlike an idle or heartbeat deadline, which the agent moves, nothing would bring this one back. A changed setting applies to tickets created afterwards and to waiting tickets after a restart. A `starving` ticket ends `unsatisfiable` like a `waiting` one when no matchable boards could serve it for 60 s, and its reserved boards return to the queue then; the plan's ticket diagram shows that edge only from `waiting`. Single-item tickets never starve: the queue already gives each freed board to the oldest ticket it can serve.

**Rejected:** arming the timers again when the clock synchronizes (`clockSynchronized`), because the cap already bounds the delay and the earlier deadline it would compute matters only for the few minutes after a restart. **Rejected:** re-reading the setting for every waiting ticket on each change, because it needs a pass over the queue on a settings write for a parameter that is rarely changed.

## A multi-board lease whose board is unplugged ends board_removed

Status: decided (#32)

Plan U32 says a failure of one board ends the whole lease with `board_error` and the board ID. An unplugged board ends its lease `board_removed` (and a different board in its slot `board_replaced`), as it does for a single-board lease, with `end.boardId` naming it; the other boards of the lease enter cleanup. `board_error` stays the end for a board that is present but fails (a power cycle that does not bring it back, a simulator that exits). One board's end reason does not depend on how many boards the lease holds.

**Rejected:** `board_error` for an unplugged board of a multi-board lease, because the same event would end a lease with a different reason depending on its size, and clients would have to treat both as removal.

## Joining the queue emits ticket.queued

Status: decided (#26)

A lease request that joins the queue emits `ticket.queued` with the ticket's ID, in the command that creates the ticket, so the owner's Queue view and the board list's queue lengths change as tickets arrive (plan U25), as they do when tickets leave. Like the other ticket events it carries the ticket's ID in the event row, so the ticket's owner and the farm owner see it. A request granted at once creates no ticket and emits none.

**Rejected:** refetching the queue on a timer in the web UI, which the plan's live layer rules out, and which shows a new ticket only at the next poll.

## The long-lease cap is one number of boards for every chip

Status: decided (#28)

`longLeaseLimitPerChip` is one optional number that applies to each chip on its own: long leases may hold at most that many boards of a chip at once, counted in boards, so a long lease of two C6 boards counts two. It is absent (no cap) by default, as plan R10 settles. A long request is refused `long_lease_limit` when no assignment of matchable boards could serve it even in time while taking at most the room of each chip, counting the boards of one chip that its items need together (two C6 items under a cap of one are refused whether the boards are free or busy); otherwise it is allocated or queued as any request. A waiting long ticket is offered only boards of chips with room, so a queued long ticket never takes the cap past its value, and one that the cap leaves no assignment for (queued before the cap was set or lowered) is left out of the queue pass: it reserves no board while it starves. Boards without a chip (generic serial) are not capped.

**Rejected:** a cap per chip family or a map of chip to cap, because one board per chip is the common farm and a single number already says "leave some boards for short tests". **Rejected:** counting long leases instead of boards, because the point of the cap is boards left for normal leases. **Rejected:** refusing a long request whenever any matching chip is at the cap, because a request for any C6 or C3 can still be served by the chip with room.

## A long lease's until counts from its grant and may move both ways

Status: decided (#28)

`until` may be at most `longLeaseMaxDuration` (default 7 days, at most 30 days) after the lease's grant, at the request counted from the request, and not after the token's expiry. A renewal checks the new `until` against the same limit counted from the grant, so extensions never make the lease longer than the maximum in total ("`until` can be extended up to that limit", docs/spec.md); it may also move `until` earlier. A long ticket still waiting at its `until` expires (`ticket_expired`, reason `until`), since its lease would be over at once; a queue pass expires one whose `until` passed while the server was down before it could be granted.

**Rejected:** a limit counted from the renewal, because a lease renewed every day would never end. **Rejected:** granting a long ticket past its `until` and ending the lease at once, because the board would go through a cleanup for nothing.

## A long lease granted from a ticket has a claim window

Status: decided (#28)

A long lease has no idle deadline, but one granted from the queue keeps its request's `idleTimeout` as the claim window until the first call that names it (plan KTD11), and ends `expired_idle` if nobody claims it. The claim sets `idle_timeout` and `idle_expires_at` to null. A long lease granted at once is claimed by its request and has neither from the start. Without the window, a long ticket whose agent gave up would hold a board until its `until`, which may be days away.

**Rejected:** no idle deadline from the grant, for the reason above.

## The long-lease log cap applies to each board's log and keeps the newest segment

Status: decided (#28)

The cap of a long lease's log (`logs.longLeaseMaxBytes`, default 1 GB) applies to each board's log in the lease, which is the unit the writer, the reader and the cursors already work on; a lease of several boards may use that much per board. Past it, the writer deletes the oldest closed segments after the first (the start of the test, docs/spec.md) and never the newest, and a `gap` marker names every segment deleted so far. A writer opened again after a restart counts the segments an earlier run deleted from the gap after the first segment in the index, without their sizes. The marker is appended to the current segment without the rotation check, so a cap smaller than a few segments cannot make the writer rotate and trim in a loop.

**Rejected:** one cap shared by all boards of the lease, because the writers of a lease are independent and one board's chatter would delete another board's log. **Rejected:** deleting the newest closed segment when the cap is passed at the close, because it holds the end of the test, which is what an agent reads first.

## Force release and hold hands the board over without a cleanup in between

Status: decided (#27)

"Force release and hold" (plan U26, KTD12) ends the agent's lease `revoked_by_user`, with detail `hold`, and writes the owner's hold on the board in the same command. The board keeps `leased` and `needs_cleanup`, gets no cleanup, and the cleanup runs when the hold ends, like after any lease. The owner takes a board whose firmware and flash the agent left as they were, which is what someone who takes a board to the desk to look at expects, and the eFuse check after the hold still compares with the baseline from before the agent's lease. Holding a board under the owner's own lease (the owner's ordinary ticket was granted) hands it over the same way, ending that lease `released`.

**Rejected:** ending the lease and placing the hold once its cleanup has finished, because the queue would grant the freed board to the oldest waiting ticket first, and the owner would have to win a race with the agents, which is the priority ticket KTD12 rules out in the other direction. **Rejected:** cleaning the board before the hold takes it, because cleaning erases what the owner may want to see, and the board is cleaned after the hold anyway.

## A hold takes a board in or out of the pool, but not one that is busy or broken

Status: decided (#27)

The owner can hold a board without a lease that is `free`, `unidentified`, `disabled` (excluded from the pool), `powered_off`, or `offline`: an unplugged board stays `offline` under its hold and comes back `leased`. A board being cleaned, probed or power-cycled is refused until that has finished, and one in `error`, `unreachable` or `tainted` until the owner has retried or re-baselined it (`board_unavailable`, with a hint for each). A held board shows `leased`, so a hold on a broken board would hide why it left the pool, and the cleanup after the hold would act as a retry nobody asked for. A free board reserved for the oldest starving ticket (plan U32) can be held too: the owner outranks the queue, and the next queue pass moves the reservation to another free board or, without one, waits for the next board freed. The starving ticket then waits longer, which is the owner's choice to make.

**Rejected:** holding a board in any status, because a hold over `tainted` would hide the eFuse change until the hold ends. **Rejected:** a separate `held` board status, because the engine, the allocator and the UI already tell a hold by the lease's mode (`unavailableReason` `held`), and a new status would need every status switch to learn it.

## The owner's ordinary ticket for a leased board grants an ordinary lease, which the owner then holds

Status: decided (#27)

Plan U26 offers, for a board an agent leases, "an ordinary FIFO ticket for that board". The web UI's "Queue for this board" sends `POST /leases` with `{"selector": {"boardId": …}}` as the owner: an ordinary ticket, which needs no heartbeat (KTD12) and is granted in queue order as an ordinary lease with the default `idleTimeout`. The owner then holds the board, which hands that lease over (it ends `released`). Tickets keep the modes `normal` and `long`; no ticket turns into a hold when it is granted.

**Rejected:** a ticket of mode `hold` whose grant creates the hold, because it would be a queue entry with rules of its own (an owner-only mode, a note on the ticket), which is what "no priority tickets" and the schema's "a hold is never queued" keep out. Its cost is that a ticket granted while the owner is away ends `expired_idle` after the `idleTimeout`, and the board goes to the next ticket.

## A lease records the agent session that requested it, and list_my_leases marks the caller's

Status: decided (#163)

Leases belong to a token's name, and since `by login` every agent session on a machine sends the same token, so `GET /leases?owner=me` and `list_my_leases` gave each session the others' leases as its own, and an agent that released "its" leases after a restart could release another session's board in the middle of its work. A client now names its agent session in the `Boardyard-Session` header (1 to 128 visible ASCII characters); `POST /leases` stores it on the lease, or on the ticket and then on the lease its grant creates, and every `Lease` carries it as `session`. `by` sends `BOARDYARD_SESSION`, else the session ID an agent harness gives the commands it runs (Claude Code's `CLAUDE_CODE_SESSION_ID`, which it sets for its shell commands and its stdio MCP servers alike, so `by` and `by mcp` of one Claude Code session name the same session), else nothing; `by mcp` falls back to a UUID made at its start, so it always names one. `by` sends the session only beside the token, so a server the configuration file's token is withheld from does not learn the harness's session ID either. `list_my_leases` still lists every lease of the token, each with `thisSession`.

`thisSession` is a hint, not proof. Subagents of one Claude Code session (the Agent tool, multi-agent workflows) see its `CLAUDE_CODE_SESSION_ID` and nothing of their own, and share its one `by mcp`, so their leases all count as that session's; a `by mcp` without a harness ID is a new session after a restart, and a harness may change its session ID while its `by mcp` keeps the one it read at its start. The guide therefore tells agents to use or release only a lease whose ID they kept or whose label they set, and to give each task its own label.

The session is a mark, not a permission: every session of a token is the same principal, and a lease of another session can still be read, renewed and released with the token. **Rejected:** filtering `list_my_leases` to the caller's session, because a `by mcp` without a harness session ID is a new session after a restart, the case `list_my_leases` exists for, and would no longer find its own leases at all; marked, they are still listed, and their label tells them apart. **Rejected:** refusing another session's lease, because a `by` command run without the harness variable, or a session restarted, would lose its own leases, and a session ID the client chooses itself proves nothing. **Rejected:** only telling agents to set a unique `--label`, because an agent that forgot one, or a lease granted to another session with the same label, still looks like one's own.

## A waiting ticket says what the boards it may get are busy with

Status: decided (#207)

`Waiting in the queue: position 1` looked the same while a board was cleaned after its last lease, about ten seconds, and while another agent held it for hours. A queued `Ticket` therefore carries `waitingFor`: every board that can serve one of its items, with its `status` and an `unavailableReason`. `by` writes it after the position, and the MCP tools return it with the ticket.

The reason is the one `GET /boards` gives, with two exceptions, because it answers why this ticket does not get the board, not whether anybody could. A board reserved for this ticket has no reason: to the ticket it is free, and calling it `reserved` would blame another request. A free board that the cap on long leases keeps from a long ticket is `long_lease_limit`, a code only tickets use, since to every normal request the board is free. A board that can no longer be leased is not in the list, so `unservedItems` names the items without one; otherwise a ticket whose board was unplugged would say nothing until it ends 60 s later.

**Rejected:** matching the boards of `GET /boards` in the client, because the server alone decides which boards count for a ticket (holds, the pool, `efuse_writable`, reservations, the cap), and each client would need the rules. **Rejected:** listing the unavailable boards in `waitingFor` too, because no ticket waits for them, and a request that three good boards can serve would name the unplugged fourth. **Rejected:** an estimate of the wait, because a lease may be released at any moment or renewed up to `maxDuration`.
