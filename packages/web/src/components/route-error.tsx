// The error of a route that could not load (docs/features/web-ui-technical.md): a check in `beforeLoad` that failed,
// such as the session read while the server restarts. The same InlineError as a failed query, with a Retry button
// that runs the route's checks again.

import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { InlineError } from "./query-state.tsx";

export function RouteError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const [retrying, setRetrying] = useState(false);
  async function retry() {
    setRetrying(true);
    try {
      reset();
      await router.invalidate();
    } finally {
      setRetrying(false);
    }
  }
  return (
    <div className="flex min-h-svh items-center justify-center p-4">
      <div className="grid w-full max-w-md gap-4">
        <p className="text-center text-lg font-semibold tracking-tight">boardyard</p>
        <InlineError error={error} onRetry={() => void retry()} retrying={retrying} />
      </div>
    </div>
  );
}
