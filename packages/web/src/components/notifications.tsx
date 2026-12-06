// The notification icon of the layout (plan U28; docs/spec.md, "Notifications"): a bell with the unread count, and
// a list of the newest notifications with their level, text, repeat count and time. Clicking one marks it read and
// opens the board or the sessions it is about; "Mark all read" clears the counter; "Show more" reads 50 more.

import type { Notification } from "@boardyard/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Bell, CircleAlert, Info, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { api } from "../api/client.ts";
import { NOTIFICATION_PAGE, notificationsQuery, queryKeys } from "../api/queries.ts";
import { formatTime } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";

/** The counter shows at most this; more unread show as `99+`. */
const MAX_SHOWN_COUNT = 99;

const LEVEL = {
  error: { icon: CircleAlert, className: "text-destructive", label: "Error" },
  warning: { icon: TriangleAlert, className: "text-amber-600", label: "Warning" },
  info: { icon: Info, className: "text-muted-foreground", label: "Info" },
} as const;

function NotificationItem({ notification, onOpen }: { notification: Notification; onOpen: () => void }) {
  const level = LEVEL[notification.level];
  const Icon = level.icon;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        data-notification-id={notification.id}
        data-read={notification.read}
        className={cn(
          "flex w-full gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-muted",
          notification.read ? "text-muted-foreground" : "font-medium",
        )}
      >
        <Icon className={cn("mt-0.5 size-4 shrink-0", level.className)} aria-label={level.label} />
        <span className="grid flex-1 gap-0.5">
          <span className="break-words">
            {notification.text}
            {notification.count > 1 ? <span className="ml-1 text-muted-foreground">×{notification.count}</span> : null}
          </span>
          <span className="text-xs font-normal text-muted-foreground">{formatTime(notification.lastAt)}</span>
        </span>
        {notification.read ? null : <span className="mt-1.5 size-2 shrink-0 rounded-full bg-primary" aria-hidden />}
      </button>
    </li>
  );
}

export function Notifications() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(NOTIFICATION_PAGE);
  const query = useQuery(notificationsQuery(limit));
  const unread = query.data?.unread ?? 0;
  const refetch = () => queryClient.invalidateQueries({ queryKey: queryKeys.notifications });
  // A failure is reported by the app's toast, as for every mutation.
  const read = useMutation({ mutationFn: api.readNotification, onSuccess: refetch });
  const readAll = useMutation({ mutationFn: api.readAllNotifications, onSuccess: refetch });

  const openItem = (notification: Notification) => {
    if (!notification.read) read.mutate(notification.id);
    setOpen(false);
    if (notification.boardId !== null) {
      void navigate({ to: "/boards/$boardId", params: { boardId: notification.boardId } });
    } else if (notification.leaseId !== null) {
      void navigate({ to: "/sessions" });
    } else if (notification.url?.startsWith("https://") === true) {
      // Only a page on https: the URL comes from GitHub's answer, through the server.
      window.open(notification.url, "_blank", "noopener,noreferrer");
    }
  };

  const shown = query.data?.notifications ?? [];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative"
          aria-label={unread === 0 ? "Notifications" : `Notifications, ${unread} unread`}
        >
          <Bell />
          {unread === 0 ? null : (
            <span
              data-unread-count
              className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-destructive px-1 text-[10px] leading-4 font-semibold text-white"
            >
              {unread > MAX_SHOWN_COUNT ? `${MAX_SHOWN_COUNT}+` : unread}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(24rem,calc(100vw-2rem))] p-2">
        <div className="flex items-center justify-between px-2 py-1">
          <p className="text-sm font-medium">Notifications</p>
          <Button
            variant="ghost"
            size="sm"
            disabled={unread === 0 || readAll.isPending}
            onClick={() => readAll.mutate()}
          >
            Mark all read
          </Button>
        </div>
        {query.isError ? (
          <p className="px-2 py-2 text-sm text-destructive">Notifications could not be read.</p>
        ) : query.isPending ? (
          <p className="px-2 py-2 text-sm text-muted-foreground">Loading…</p>
        ) : shown.length === 0 ? (
          <p className="px-2 py-2 text-sm text-muted-foreground">No notifications.</p>
        ) : (
          <ul className="grid max-h-[60vh] gap-0.5 overflow-y-auto">
            {shown.map((notification) => (
              <NotificationItem
                key={notification.id}
                notification={notification}
                onOpen={() => openItem(notification)}
              />
            ))}
          </ul>
        )}
        {query.data !== undefined && query.data.total > shown.length ? (
          <Button
            variant="ghost"
            size="sm"
            className="mt-1 w-full"
            disabled={query.isFetching}
            onClick={() => setLimit((current) => current + NOTIFICATION_PAGE)}
          >
            Show more
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
