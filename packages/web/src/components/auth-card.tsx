// The frame of the account screens (setup, login; docs/features/web-ui-technical.md): a centred card with the farm's
// name, a title, the form and its error; `wide` for the restore from a backup, whose preview is a table.

import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { InlineError } from "./query-state.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card.tsx";

export function AuthCard({
  title,
  description,
  error,
  wide = false,
  children,
}: {
  title: string;
  description: string;
  error: unknown;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-svh items-center justify-center p-4">
      <div className={cn("grid w-full gap-6", wide ? "max-w-3xl" : "max-w-sm")}>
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
