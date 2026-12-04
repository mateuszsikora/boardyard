// The confirmation every destructive action asks for (plan U25; docs/features/web-ui-user.md): revoke a token, force
// release, remove a ticket, erase. A button that opens a dialog saying what will happen; the action runs only on
// its confirm button, and the dialog closes once the action succeeded. A failed action is a toast, as every failed
// mutation is, and the dialog stays open.

import type * as React from "react";
import { useState } from "react";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogFooter } from "./ui/dialog.tsx";

export type ConfirmActionProps = {
  /** The button that opens the dialog. */
  children: React.ReactNode;
  title: string;
  description: React.ReactNode;
  /** The label of the button that runs the action, e.g. `Force release`. */
  confirm: string;
  /** Runs the action; the dialog closes when it resolves. */
  onConfirm: () => Promise<unknown>;
  variant?: React.ComponentProps<typeof Button>["variant"];
  size?: React.ComponentProps<typeof Button>["size"];
  disabled?: boolean;
  /** The tooltip of the opening button. */
  hint?: string;
};

export function ConfirmAction({
  children,
  title,
  description,
  confirm,
  onConfirm,
  variant = "outline",
  size = "sm",
  disabled,
  hint,
}: ConfirmActionProps) {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const run = async () => {
    setRunning(true);
    try {
      await onConfirm();
      setOpen(false);
    } catch {
      // The mutation's toast says what failed; the owner may try again or cancel.
    } finally {
      setRunning(false);
    }
  };
  return (
    <>
      <Button variant={variant} size={size} disabled={disabled} title={hint} onClick={() => setOpen(true)}>
        {children}
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={title} description={description}>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={running}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => void run()} disabled={running}>
            {confirm}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
