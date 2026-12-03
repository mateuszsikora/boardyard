// Toasts of the web UI (docs/features/web-ui-technical.md): how a failed mutation is reported. A small store and
// its renderer instead of a toast library: the common ones inject a <style> element at runtime, which the server's
// Content-Security-Policy refuses (docs/decisions/web.md).

import { X } from "lucide-react";
import { useSyncExternalStore } from "react";
import { cn } from "../lib/utils.ts";

export type Toast = {
  readonly id: number;
  readonly kind: "error" | "success";
  readonly title: string;
  readonly description?: string;
};

/** How long a toast stays before it closes on its own. */
export const TOAST_MS = 8_000;

let toasts: readonly Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(next: readonly Toast[]): void {
  toasts = next;
  for (const listener of listeners) listener();
}

export function dismissToast(id: number): void {
  emit(toasts.filter((toast) => toast.id !== id));
}

/** Shows a toast and returns its ID; it closes after TOAST_MS or when the owner closes it. */
export function showToast(toast: Omit<Toast, "id">): number {
  const id = nextId++;
  emit([...toasts, { ...toast, id }].slice(-5));
  setTimeout(() => dismissToast(id), TOAST_MS);
  return id;
}

/** The toasts shown now. */
export function currentToasts(): readonly Toast[] {
  return toasts;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Renders the toasts in the bottom right corner; mounted once, at the root of the app. */
export function Toaster() {
  const shown = useSyncExternalStore(subscribe, currentToasts, currentToasts);
  return (
    <section
      aria-label="Messages"
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-full max-w-sm flex-col gap-2"
    >
      {shown.map((toast) => (
        <div
          key={toast.id}
          role={toast.kind === "error" ? "alert" : "status"}
          className={cn(
            "pointer-events-auto flex items-start gap-3 rounded-lg border bg-popover p-4 text-popover-foreground shadow-lg",
            toast.kind === "error" && "border-destructive/50",
          )}
        >
          <div className="grid flex-1 gap-1">
            <p className={cn("text-sm font-medium", toast.kind === "error" && "text-destructive")}>{toast.title}</p>
            {toast.description === undefined ? null : (
              <p className="text-sm text-muted-foreground">{toast.description}</p>
            )}
          </div>
          <button
            type="button"
            aria-label="Close"
            className="rounded-sm text-muted-foreground hover:text-foreground"
            onClick={() => dismissToast(toast.id)}
          >
            <X className="size-4" />
          </button>
        </div>
      ))}
    </section>
  );
}
