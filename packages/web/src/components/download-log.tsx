// The "Download log" button of a lease's board (plan U25, R14; docs/features/web-ui-user.md).

import { useMutation } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { downloadLog, MAX_LOG_PAGES } from "../lib/log-download.ts";
import { showToast } from "./toaster.tsx";
import { Button } from "./ui/button.tsx";

export function DownloadLogButton({ leaseId, boardId, label }: { leaseId: string; boardId: string; label?: string }) {
  const download = useMutation({
    mutationFn: () => downloadLog(leaseId, boardId),
    onSuccess: ({ cut }) => {
      if (cut) {
        showToast({
          kind: "error",
          title: `The log of ${boardId} was cut after ${MAX_LOG_PAGES} MiB.`,
          description: "The file holds its beginning and says where it stops.",
        });
      }
    },
  });
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => download.mutate()}
      disabled={download.isPending}
      title={`The serial log of ${boardId} in lease ${leaseId}, as text.`}
    >
      <Download />
      {download.isPending ? "Downloading…" : (label ?? "Download log")}
    </Button>
  );
}
