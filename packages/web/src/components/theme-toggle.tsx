// The theme switch in the layout's header (docs/features/web-ui-user.md, "The theme"): Light, Dark and Auto, which
// follows the system, as three icon buttons of which the current one is pressed.

import { type LucideIcon, Monitor, Moon, Sun } from "lucide-react";
import { setThemeChoice, type ThemeChoice, useThemeChoice } from "../lib/theme.ts";
import { cn } from "../lib/utils.ts";

const OPTIONS: { value: ThemeChoice; label: string; title: string; icon: LucideIcon }[] = [
  { value: "light", label: "Light", title: "Light theme", icon: Sun },
  { value: "dark", label: "Dark", title: "Dark theme", icon: Moon },
  { value: "system", label: "Auto", title: "Auto: follow the system's theme", icon: Monitor },
];

export function ThemeToggle({ className }: { className?: string }) {
  const choice = useThemeChoice();
  return (
    <fieldset aria-label="Theme" className={cn("flex items-center gap-0.5 rounded-md border p-0.5", className)}>
      {OPTIONS.map((option) => {
        const pressed = choice === option.value;
        const Icon = option.icon;
        return (
          <button
            key={option.value}
            type="button"
            data-theme-choice={option.value}
            aria-pressed={pressed}
            aria-label={option.label}
            title={option.title}
            onClick={() => setThemeChoice(option.value)}
            className={cn(
              "inline-flex size-7 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              pressed && "bg-accent text-foreground",
            )}
          >
            <Icon className="size-4" aria-hidden="true" />
          </button>
        );
      })}
    </fieldset>
  );
}
