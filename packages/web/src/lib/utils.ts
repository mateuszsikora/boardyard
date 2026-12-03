// Class name helper of the shadcn/ui components (docs/features/web-ui-technical.md): joins conditional class names
// and lets a later Tailwind class override an earlier one of the same kind.

import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
