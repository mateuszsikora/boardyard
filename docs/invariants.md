# Invariants

Numbered domain rules of boardyard, each enforced by a test it names. How to add one, and why the numbers are bold text rather than an ordered list, is in [the documentation guide](guides/documentation.md#invariants).

- **1.** A lease that has ended is never accepted again: every call that names it is refused with `lease_ended` and its end reason.
  `packages/server/test/leases/engine.test.ts::refuses every operation on an ended lease with lease_ended and the end reason`
  `packages/server/test/leases/engine.test.ts::answers a repeated release with lease_ended, reason released`
- **2.** Only the principal that owns a lease or a ticket can use it; any other gets `lease_not_owned` or `ticket_not_owned`.
  `packages/server/test/leases/engine.test.ts::refuses a second principal on every lease operation with lease_not_owned`
  `packages/server/test/leases/engine.test.ts::refuses another principal's ticket with ticket_not_owned`
- **3.** A freed board goes to the oldest queued ticket it can serve, whatever selectors younger tickets have.
  `packages/server/test/leases/engine.test.ts::gives a freed board to the older of two matching tickets, though the newer one is more specific (AE2)`
- **4.** A board is granted again only after the tunnels of its ended lease were closed and its cleanup finished with `free`.
  `packages/server/test/leases/engine.test.ts::closes tunnels before the board enters cleaning and before any ticket is granted`
  `packages/server/test/leases/engine.test.ts::queues a ticket at position 1 when matching boards are busy, and grants it after cleanup`
  `packages/server/test/leases/engine.test.ts::takes a board whose cleanup fails out of the pool and keeps needs_cleanup`
- **5.** A lease holds all the boards it asked for or none; a ticket waits for all of them at once.
  `packages/server/test/leases/engine.test.ts::allocates several items all at once, or queues all of them`
  `packages/server/test/leases/allocator.test.ts::returns null unless every selector gets its own board`
- **6.** A lease engine command that fails changes neither the database, nor the engine's memory, nor what event subscribers see.
  `packages/server/test/leases/engine.test.ts::changes neither SQLite nor memory nor subscribers when a command fails`
- **7.** A lease request repeated with the same `Idempotency-Key` and body within 10 minutes gets the lease or ticket of the first request, never a second one, also after a restart.
  `packages/server/test/api/leases.test.ts::returns the same lease, then the same ticket, for the same key within 10 minutes`
  `packages/server/test/leases/engine.test.ts::keeps idempotency keys across a restart, stored with the lease or ticket they produced`
- **8.** A principal without owner scope never gets an event about another owner's lease or ticket, neither live nor read after a cursor.
  `packages/server/test/api/events.test.ts::sends a client ticket.granted then lease.ended for its lease, and board events, but not other tokens' events`
  `packages/server/test/api/events.test.ts::lists the caller's events and board events after a cursor, and every event to the owner`
- **9.** The farm never probes a leased board: an interface that comes back in the slot of a leased board belongs to that board, whatever its USB ID, unless its USB descriptors prove another fingerprint, which ends the lease with `board_replaced`.
  `packages/server/test/boards/registry.test.ts::keeps a native-USB board removed and re-added within 10 s in the same slot, without board.removed`
  `packages/server/test/boards/registry.test.ts::treats a device with another VID/PID in the same slot as the same board, with board.interface_changed (AE1)`
  `packages/server/test/boards/registry.test.ts::ends the lease board_replaced when a different fingerprint appears in the slot of the leased board`
- **10.** A board's ID follows from its fingerprint: the same fingerprint gets the same board, with its tags, in any slot, and a board is never deleted when it is unplugged.
  `packages/server/test/boards/identity.test.ts::uses the short chip and 6 hex digits of the fingerprint's hash, like c6-a1b2c3`
  `packages/server/test/boards/registry.test.ts::keeps the ID and tags of a board replugged into another slot`
- **11.** What the owner reads of a board's serial output never reaches the board and never keeps a lease alive: the serial preview writes nothing to the board and, like the owner's log read, does not move the lease's idle deadline.
  `packages/server/test/api/preview.test.ts::shows a leased board's bytes from the lease's port, and opening it does not move the lease's idle deadline`
  `packages/server/test/api/owner-views.test.ts::reads any lease's log for the owner, ended ones included, without counting as activity`
