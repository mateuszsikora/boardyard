// The frame of the account screens (setup, login; docs/features/web-ui-technical.md): a centred card with the farm's
// name, a title, the form and its error.

import type * as React from "react";
import { InlineError } from "./query-state.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card.tsx";

export function AuthCard({
  title,
  description,
  error,
  children,
}: {
  title: string;
  description: string;
  error: unknown;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-svh items-center justify-center p-4">
      <div className="grid w-full max-w-sm gap-6">
        <p className="text-center text-lg font-semibold tracking-tight">boardyard</p>
        <Card>
          <CardHeader>
            <CardTitle className="text-xl">{title}</CardTitle>
            <CardDescription>{description}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            {error === null || error === undefined ? null : <InlineError error={error} />}
            {children}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
