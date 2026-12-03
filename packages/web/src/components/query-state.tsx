// The one pattern every view uses for a query's states (plan U24; docs/features/web-ui-technical.md): a skeleton
// while it loads, a message when it holds nothing, the error inline with a Retry button, and the data otherwise.
// Mutation errors are not shown here: they are toasts (main.tsx).

import { BoardyardError } from "@boardyard/shared";
import type { UseQueryResult } from "@tanstack/react-query";
import { CircleAlert, RotateCw } from "lucide-react";
import type * as React from "react";
import { Button } from "./ui/button.tsx";
import { Skeleton } from "./ui/skeleton.tsx";

/** The message and hint the UI shows for an error. */
export function describeError(error: unknown): { message: string; hint: string } {
  if (error instanceof BoardyardError) return { message: error.message, hint: error.hint };
  return { message: error instanceof Error ? error.message : String(error), hint: "" };
}

/** An error in place of the data it kept from loading, with a Retry button. */
export function InlineError({
  error,
  onRetry,
  retrying,
}: {
  error: unknown;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const { message, hint } = describeError(error);
  return (
    <div role="alert" className="flex items-start gap-3 rounded-lg border border-destructive/50 p-4">
      <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="grid flex-1 gap-1">
        <p className="text-sm font-medium text-destructive">{message}</p>
        {hint === "" ? null : <p className="text-sm text-muted-foreground">{hint}</p>}
      </div>
      {onRetry === undefined ? null : (
        <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
          <RotateCw className={retrying ? "animate-spin" : undefined} />
          Retry
        </Button>
      )}
    </div>
  );
}

/** Rows of skeletons: the default placeholder of a list that is loading. */
export function SkeletonRows({ rows = 3 }: { rows?: number }) {
  return (
    <div className="grid gap-2" role="status" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
        <Skeleton key={i} className="h-10 w-full" />
      ))}
    </div>
  );
}

/** A query's data through `children`, or its loading, empty or error state. */
export function QueryState<T>({
  query,
  isEmpty,
  empty,
  skeleton,
  children,
}: {
  query: UseQueryResult<T>;
  /** True when the data holds nothing to show; `empty` is shown then. */
  isEmpty?: (data: T) => boolean;
  empty?: React.ReactNode;
  skeleton?: React.ReactNode;
  children: (data: T) => React.ReactNode;
}) {
  if (query.isPending) return skeleton ?? <SkeletonRows />;
  const error = query.isError ? (
    <InlineError error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
  ) : null;
  // A failed first load has no data; a failed refetch keeps the data it had, shown below its error.
  if (query.data === undefined) return error;
  const body = isEmpty?.(query.data) ? (
    <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{empty}</p>
  ) : (
    children(query.data)
  );
  return error === null ? (
    body
  ) : (
    <div className="grid gap-4">
      {error}
      {body}
    </div>
  );
}
