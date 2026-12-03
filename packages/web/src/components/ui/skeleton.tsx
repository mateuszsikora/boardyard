// shadcn/ui Skeleton (docs/features/web-ui-technical.md): the placeholder of data that is loading.

import type * as React from "react";
import { cn } from "../../lib/utils.ts";

export function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="skeleton" className={cn("animate-pulse rounded-md bg-accent", className)} {...props} />;
}
