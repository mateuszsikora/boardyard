// The Board view (plan U25, U26; docs/spec.md, "UI"; docs/features/web-ui-user.md): one board's status and lease,
// the owner's actions (identify, unplug check, pool, cleanup by hand, retry or re-baseline, the flash test, force
// release, the manual hold), where it sits on the hub, its settings, its details, its odometer and flash health, the
// live serial preview, and its recent leases with their logs.

import type { Board, BoardDetail, Health } from "@boardyard/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type * as React from "react";
import type { LiveSocket } from "../api/live.ts";
import { boardQuery, slotsQuery } from "../api/queries.ts";
import {
  CleanupAction,
  cannotBlink,
  FlashTestAction,
  ForceReleaseButton,
  IdentifyToggle,
  PoolButton,
  RecoverAction,
} from "../components/board-actions.tsx";
import { BoardSettingsSection, HoldActions } from "../components/board-settings.tsx";
import { BoardStatusBadge } from "../components/board-status.tsx";
import { DownloadLogButton } from "../components/download-log.tsx";
import { QueryState } from "../components/query-state.tsx";
import { SerialPreview } from "../components/serial-preview.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { UnplugCheck } from "../components/unplug-check.tsx";
import { formatBytes, formatOwner, formatRemaining, formatTime, hardDeadline, useNow } from "../lib/format.ts";

function Section({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={`grid content-start gap-3 rounded-xl border bg-card p-5 shadow-sm ${className ?? ""}`}>
      <h2 className="font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Whether the preview can show anything: a board that is absent or unreachable gets a placeholder instead. */
export function previewPlaceholder(board: Board): string | null {
  if (board.status === "offline" || !board.interfaces.some((each) => each.present)) {
    return "The board is not plugged in, so there is nothing to show.";
  }
  if (board.status === "unreachable") {
    return "The board does not answer on its port. Retry it once its firmware lets the farm reach it again.";
  }
  return null;
}

function LeaseSection({ board, now }: { board: Board; now: number }) {
  const holder = board.holder;
  if (holder === null) {
    return (
      <Section title="Lease">
        <p className="text-sm text-muted-foreground">No lease.</p>
        <div className="flex flex-wrap gap-2">
          <HoldActions board={board} />
        </div>
      </Section>
    );
  }
  const deadline = hardDeadline(holder);
  return (
    <Section title="Lease">
      <Facts
        rows={[
          ["Holder", formatOwner(holder.owner)],
          [
            "Lease",
            <span key="lease" className="font-mono text-xs">
              {holder.leaseId}
            </span>,
          ],
          ...(holder.label === null ? [] : ([["Label", holder.label]] as [string, React.ReactNode][])),
          ["Mode", holder.mode === "hold" ? "manual hold" : holder.mode],
          ...(holder.mode === "hold" ? ([["Note", holder.note ?? "–"]] as [string, React.ReactNode][]) : []),
          ["Since", formatTime(holder.since)],
          ["Ends in", deadline === null ? "no deadline" : `${formatRemaining(deadline, now)} at most`],
          [
            "Idle deadline",
            holder.idleExpiresAt === null
              ? "none"
              : `${formatTime(holder.idleExpiresAt)}, as last read; the agent's activity moves it later`,
          ],
        ]}
      />
      <div className="flex flex-wrap gap-2">
        {holder.mode === "hold" ? null : <ForceReleaseButton board={board} />}
        <HoldActions board={board} />
      </div>
    </Section>
  );
}

function ActionsSection({ board }: { board: Board }) {
  const blink = cannotBlink(board);
  return (
    <Section title="Actions">
      <div className="grid gap-3">
        <div className="grid gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <IdentifyToggle board={board} />
            <PoolButton board={board} />
            <RecoverAction board={board} />
          </div>
          {blink === null ? null : <p className="text-xs text-muted-foreground">Identify: {blink}</p>}
        </div>
        <div className="grid gap-1">
          <p className="text-sm font-medium">Cleanup by hand</p>
          <CleanupAction board={board} />
        </div>
      </div>
    </Section>
  );
}

function DetailsSection({ board }: { board: Board }) {
  const capabilities = Object.entries(board.capabilities)
    .filter(([name, value]) => value !== false && value !== "none" && name !== "efuse_writable")
    .map(([name, value]) => (value === true ? name : `${name}: ${value}`));
  return (
    <Section title="Details">
      <Facts
        rows={[
          ["Family", board.family],
          ["Chip", board.chip ?? "–"],
          [
            "Fingerprint",
            <span
              key="fingerprint"
              className="font-mono text-xs"
            >{`${board.fingerprint.kind} ${board.fingerprint.value}`}</span>,
          ],
          ["Flash", board.flashSize === null ? "–" : formatBytes(board.flashSize)],
          ["Recoverable", board.recoverable ? "yes: it has a UART bridge" : "no: native USB only"],
          ["Capabilities", capabilities.join(", ")],
          ["eFuse protection", board.capabilities.efuse_writable ? "off (expendable board)" : "on"],
          [
            "Tags",
            board.tags.length === 0 ? (
              "–"
            ) : (
              <span key="tags" className="flex flex-wrap gap-1">
                {board.tags.map((tag) => (
                  <Badge key={tag} variant="secondary" className="font-mono">
                    {tag}
                  </Badge>
                ))}
              </span>
            ),
          ],
          ["Note", board.note ?? "–"],
        ]}
      />
      {board.interfaces.length === 0 ? null : (
        <div className="relative overflow-x-auto">
          <table className="w-full text-xs max-lg:whitespace-nowrap">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 pr-3 font-medium">Interface</th>
                <th className="py-1 pr-3 font-medium">Slot</th>
                <th className="py-1 pr-3 font-medium">USB ID</th>
                <th className="py-1 pr-3 font-medium">Serial</th>
                <th className="py-1 pr-3 font-medium">Device</th>
              </tr>
            </thead>
            <tbody>
              {board.interfaces.map((each) => (
                <tr key={`${each.type}-${each.slot}`} className="border-t">
                  <td className="py-1 pr-3">{each.type}</td>
                  <td className="py-1 pr-3 font-mono">{each.slot ?? "–"}</td>
                  <td className="py-1 pr-3 font-mono">{each.vid === null ? "–" : `${each.vid}:${each.pid}`}</td>
                  <td className="py-1 pr-3 font-mono">{each.serial ?? "–"}</td>
                  <td className="py-1 pr-3 font-mono">{each.present ? (each.tty ?? "present") : "absent"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

const hours = (seconds: number) => `${(seconds / 3600).toFixed(1)} h`;

function OdometerSection({ health }: { health: Health }) {
  const odometer = health.odometer;
  const failures = Object.entries(odometer.failures);
  return (
    <Section title="Odometer">
      <Facts
        rows={[
          ["First seen", formatTime(odometer.since)],
          ["Leases", odometer.leases],
          ["Leased", hours(odometer.leasedSeconds)],
          ["Powered", hours(odometer.poweredSeconds)],
          ["Flash writes", odometer.flashWrites],
          ["Erase cycles", odometer.eraseCycles],
          ["Cleanups", odometer.cleanups],
          ["Resets", odometer.resets],
          ["Power cycles", odometer.powerCycles],
          [
            "Failures",
            failures.length === 0 ? "none" : failures.map(([kind, count]) => `${kind}: ${count}`).join(", "),
          ],
        ]}
      />
      {odometer.scope === "slot" ? (
        <p className="text-xs text-muted-foreground">
          Counted for the slot: this board's fingerprint is weak, so its history stays with the slot.
        </p>
      ) : null}
    </Section>
  );
}

const result = (test: { at: string; ok: boolean } | null) =>
  test === null ? "never" : `${test.ok ? "passed" : "failed"}, ${formatTime(test.at)}`;

function FlashHealthSection({ board }: { board: Board }) {
  const health = board.health;
  return (
    <Section title="Flash health">
      <Facts
        rows={[
          [
            "Estimated wear",
            health.flashWear === null
              ? "not tracked for this board"
              : `${health.flashWear.estimatedPercent.toFixed(2)} % of ${health.flashWear.ratedCycles.toLocaleString()} rated erase cycles (a lower bound: writes through the tunnel are not counted)`,
          ],
          ["Last verify", result(health.lastVerify)],
          [
            "Last self-test",
            health.lastSelfTest === null
              ? "never"
              : `flash ${health.lastSelfTest.flash}${health.lastSelfTest.psram === null ? "" : `, PSRAM ${health.lastSelfTest.psram}`}, ${formatTime(health.lastSelfTest.at)}`,
          ],
          ["Last flash test", result(health.lastDeepTest)],
        ]}
      />
      <div>
        <FlashTestAction board={board} />
      </div>
    </Section>
  );
}

function HistorySection({ board }: { board: BoardDetail }) {
  return (
    <Section title="Recent leases" className="lg:col-span-2">
      {board.recentLeases.length === 0 ? (
        <p className="text-sm text-muted-foreground">No lease yet.</p>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="stacked-table w-full text-sm">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 pr-3 font-medium">Lease</th>
                <th className="py-1 pr-3 font-medium">Owner</th>
                <th className="py-1 pr-3 font-medium">Mode</th>
                <th className="py-1 pr-3 font-medium">Started</th>
                <th className="py-1 pr-3 font-medium">Ended</th>
                <th className="py-1 pr-3 font-medium">End reason</th>
                <th className="py-1 font-medium">
                  <span className="sr-only">Log</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {board.recentLeases.map((entry) => (
                <tr key={entry.leaseId} className="border-t">
                  <td data-label="Lease" className="py-1 pr-3 font-mono text-xs">
                    {entry.leaseId}
                  </td>
                  <td data-label="Owner" className="py-1 pr-3">
                    {formatOwner(entry.owner)}
                  </td>
                  <td data-label="Mode" className="py-1 pr-3">
                    {entry.mode}
                  </td>
                  <td data-label="Started" className="py-1 pr-3">
                    {formatTime(entry.createdAt)}
                  </td>
                  <td data-label="Ended" className="py-1 pr-3">
                    {entry.endedAt === null ? "active" : formatTime(entry.endedAt)}
                  </td>
                  <td data-label="End reason" className="py-1 pr-3">
                    {entry.endReason ?? "–"}
                  </td>
                  <td className="py-1">
                    <DownloadLogButton leaseId={entry.leaseId} boardId={board.id} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

export function BoardPage({
  boardId,
  connectPreview,
}: {
  boardId: string;
  connectPreview?: (url: string) => LiveSocket;
}) {
  const detail = useQuery(boardQuery(boardId));
  const slots = useQuery(slotsQuery);
  const now = useNow(1_000);
  return (
    <div className="grid gap-6">
      <Link to="/" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" />
        Boards
      </Link>
      <QueryState query={detail}>
        {(board) => {
          const placeholder = previewPlaceholder(board);
          return (
            <div className="grid gap-6">
              <header className="flex flex-wrap items-center gap-3">
                <h1 className="font-mono text-xl font-semibold">{board.id}</h1>
                <span className="text-muted-foreground">{board.chip ?? board.family}</span>
                <BoardStatusBadge status={board.status} />
                {board.unavailableReason === null ? null : (
                  <span className="text-sm text-muted-foreground">{board.unavailableReason.message}</span>
                )}
              </header>
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <LeaseSection board={board} now={now} />
                <ActionsSection board={board} />
                <Section title="Where it is" className="lg:col-span-2">
                  <UnplugCheck board={board} slots={slots.data?.slots ?? []} />
                </Section>
                <Section title="Serial preview" className="lg:col-span-2">
                  {placeholder === null ? (
                    <SerialPreview
                      boardId={board.id}
                      {...(connectPreview === undefined ? {} : { connect: connectPreview })}
                    />
                  ) : (
                    <p
                      className="grid h-32 place-items-center rounded-lg border border-dashed text-sm text-muted-foreground"
                      data-testid="preview-placeholder"
                    >
                      {placeholder}
                    </p>
                  )}
                </Section>
                <Section title="Settings">
                  <BoardSettingsSection board={board} />
                </Section>
                <DetailsSection board={board} />
                <OdometerSection health={board.health} />
                <FlashHealthSection board={board} />
                <HistorySection board={board} />
              </div>
            </div>
          );
        }}
      </QueryState>
    </div>
  );
}
