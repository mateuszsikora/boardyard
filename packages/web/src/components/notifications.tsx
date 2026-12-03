// The notification icon of the layout (plan U24; docs/spec.md, "Notifications"). The server keeps no notifications
// yet, so the list is always empty and the icon shows no counter.

import { Bell } from "lucide-react";
import { Button } from "./ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";

export function Notifications() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Notifications">
          <Bell />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80">
        <p className="text-sm font-medium">Notifications</p>
        <p className="mt-2 text-sm text-muted-foreground">No notifications.</p>
      </PopoverContent>
    </Popover>
  );
}
