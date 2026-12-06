// Applies the owner's theme before the page paints (docs/features/web-ui-technical.md, "The theme"), so a choice that
// differs from the system's never flashes the other theme: the class `dark` on <html> when localStorage
// `boardyard-theme` says `dark`, or says nothing (auto) while the system prefers dark. A classic script file, not
// inline, because the CSP (default-src 'self') refuses inline scripts. src/lib/theme.ts keeps the class current after.
(() => {
  let choice = null;
  try {
    choice = localStorage.getItem("boardyard-theme");
  } catch {
    // Storage blocked: auto.
  }
  const dark = choice === "dark" || (choice !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
})();
