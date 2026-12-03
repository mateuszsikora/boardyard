// The start page (plan U24; docs/features/web-ui-user.md): the farm's boards as one list, kept current by the live
// layer, through the shared query-state pattern.

import { useQuery } from "@tanstack/react-query";
import { boardsQuery } from "../api/queries.ts";
import { BoardStatusBadge } from "../components/board-status.tsx";
import { QueryState } from "../components/query-state.tsx";

export function HomePage() {
  const boards = useQuery(boardsQuery);
  return (
    <div className="grid gap-4">
      <h1 className="text-xl font-semibold">Boards</h1>
      <QueryState
        query={boards}
        isEmpty={(list) => list.boards.length === 0}
        empty="No boards yet. Plug a board into the hub and it shows here."
      >
        {(list) => (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Slot</th>
                  <th className="px-4 py-2 font-medium">Board</th>
                  <th className="px-4 py-2 font-medium">Chip</th>
                  <th className="px-4 py-2 font-medium">Status</th>
                  <th className="px-4 py-2 font-medium">Holder</th>
                  <th className="px-4 py-2 font-medium">Queue</th>
                </tr>
              </thead>
              <tbody>
                {list.boards.map((board) => (
                  <tr key={board.id} className="border-t" data-board={board.id}>
                    <td className="px-4 py-2 font-mono text-xs">{board.slot ?? "–"}</td>
                    <td className="px-4 py-2 font-mono text-xs">{board.id}</td>
                    <td className="px-4 py-2">{board.chip ?? board.family}</td>
                    <td className="px-4 py-2">
                      <BoardStatusBadge status={board.status} />
                    </td>
                    <td className="px-4 py-2">{board.holder?.owner.name ?? "–"}</td>
                    <td className="px-4 py-2">{board.queueLength}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </QueryState>
    </div>
  );
}
