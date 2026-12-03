// Where the login page may send the owner after sign-in (docs/features/web-ui-technical.md).

/** An origin no page has, to resolve a target against without a browser. */
const BASE = "http://boardyard.invalid";

/**
 * A path inside this app to return to after sign-in, or "/" for anything else, so the login page never sends the
 * owner to another site. The target must start with `/` and, resolved as a URL would be, stay on this origin: that
 * refuses `//host`, `/\host`, and `/` followed by a tab or newline and `/host`, which URL parsing strips.
 */
export function safeRedirect(target: unknown): string {
  if (typeof target !== "string" || !target.startsWith("/")) return "/";
  let url: URL;
  try {
    url = new URL(target, BASE);
  } catch {
    return "/";
  }
  return url.origin === BASE ? `${url.pathname}${url.search}${url.hash}` : "/";
}
