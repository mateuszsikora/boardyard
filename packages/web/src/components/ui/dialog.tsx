// A modal dialog on the browser's own <dialog> (docs/features/web-ui-technical.md). Not Radix's Dialog: its scroll
// lock injects a <style> element, which the server's Content-Security-Policy refuses (docs/decisions/web.md). The
// browser gives the focus trap, Escape and the backdrop; `dismissible: false` keeps Escape from closing it.

import { X } from "lucide-react";
import type * as React from "react";
import { useEffect, useRef } from "react";
import { cn } from "../../lib/utils.ts";

export type DialogProps = {
  open: boolean;
  /** Called when the owner closes it (Escape, the close button), unless `dismissible` is false. */
  onClose: () => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  /** False while closing would lose something, e.g. a new token not yet saved: Escape and the close button do nothing. */
  dismissible?: boolean;
  className?: string;
  children?: React.ReactNode;
};

export function Dialog({ open, onClose, title, description, dismissible = true, className, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) {
      // jsdom has no showModal; the attribute is what it renders.
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    } else if (!open && dialog.open) {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-label={typeof title === "string" ? title : undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (dismissible) onClose();
      }}
      className={cn(
        "m-auto w-full max-w-lg rounded-xl border bg-background p-0 text-foreground shadow-lg backdrop:bg-black/50",
        className,
      )}
    >
      {open ? (
        <div className="grid gap-4 p-6">
          <div className="flex items-start gap-4">
            <div className="grid flex-1 gap-1.5">
              <h2 className="text-lg font-semibold leading-none">{title}</h2>
              {description === undefined ? null : <div className="text-sm text-muted-foreground">{description}</div>}
            </div>
            {dismissible ? (
              <button
                type="button"
                aria-label="Close"
                className="rounded-sm text-muted-foreground hover:text-foreground"
                onClick={onClose}
              >
                <X className="size-4" />
              </button>
            ) : null}
          </div>
          {children}
        </div>
      ) : null}
    </dialog>
  );
}

export function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("flex flex-wrap justify-end gap-2", className)} {...props} />;
}
