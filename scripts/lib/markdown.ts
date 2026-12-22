/**
 * Markdown helpers shared by scripts/check-docs.ts and scripts/decisions-index.ts.
 *
 * Only `node:` built-ins are used, so the scripts run with a plain Node 24 and no install.
 * The helpers work line by line and are deliberately small: they understand ATX and setext
 * headings, fenced code blocks, inline code spans, YAML front matter, and inline or reference
 * links. That is the subset the documentation in this repository uses.
 */

export interface Heading {
  level: number;
  text: string;
  /** 1-based line number of the heading text. */
  line: number;
}

export interface Link {
  target: string;
  line: number;
}

/** An inline code span; group `ticks` holds its backticks. */
export const CODE_SPAN = /(?<ticks>`+)(?!`).*?[^`]\k<ticks>(?!`)/;
/**
 * An inline link or image; group `label` holds its text. The destination has no spaces unless it is in
 * `<…>`, so `f[T](a, b)` is not a link, as on GitHub.
 */
export const INLINE_LINK =
  /!?\[(?<label>(?:`[^`]*`|\\.|[^\\`[\]])*)\]\(\s*(?:<[^<>]*>|(?!<)(?:\\.|\((?:[^\s()]|\([^\s()]*\))*\)|[^\s\\()])+)?(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/;
const LINK_OUTSIDE_CODE = new RegExp(`${CODE_SPAN.source}|${INLINE_LINK.source}|${/`+|\\./.source}`, "g");

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Replace YAML front matter, HTML comments, fenced code blocks, and inline code spans with blanks, keeping
 * line breaks so line numbers stay valid. Everything that is code is invisible afterwards.
 */
export function maskCode(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  let frontMatter = lines[0] === "---";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (frontMatter) {
      out.push("");
      if (i > 0 && (line === "---" || line === "...")) frontMatter = false;
      continue;
    }
    const m = FENCE.exec(line);
    if (fence !== null) {
      out.push("");
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = null;
      continue;
    }
    if (m) {
      fence = m[1];
      out.push("");
      continue;
    }
    out.push(maskInlineCode(line));
  }
  // Comments last: a `<!--` inside code is already blank, as GitHub renders code literally.
  return maskHtmlComments(out.join("\n"));
}

/** Blank out HTML comments, keeping line breaks. */
export function maskHtmlComments(md: string): string {
  return md.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
}

/** Blank out inline code spans (`code`, ``co`de``) on one line. */
export function maskInlineCode(line: string): string {
  let result = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let n = 0;
      while (line[i + n] === "`") n++;
      const ticks = "`".repeat(n);
      const close = line.indexOf(ticks, i + n);
      if (close !== -1 && line[close + n] !== "`") {
        result += " ".repeat(close + n - i);
        i = close + n;
        continue;
      }
      result += ticks;
      i += n;
      continue;
    }
    result += line[i];
    i++;
  }
  return result;
}

/** Headings outside code, in document order. */
export function parseHeadings(md: string): Heading[] {
  const lines = maskCode(md).split("\n");
  const raw = md.split("\n");
  const headings: Heading[] = [];
  for (let i = 0; i < lines.length; i++) {
    const masked = lines[i];
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(masked);
    if (atx && masked.trim() !== "") {
      // Read the text from the raw line so code spans inside headings keep their content.
      const rawAtx = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(raw[i]);
      headings.push({ level: atx[1].length, text: (rawAtx?.[1] ?? "").trim(), line: i + 1 });
      continue;
    }
    const next = lines[i + 1];
    if (
      next !== undefined &&
      masked.trim() !== "" &&
      !/^ {0,3}([-*+]|\d+[.)])\s/.test(masked) &&
      !/^ {0,3}>/.test(masked) &&
      !masked.includes("|")
    ) {
      if (/^ {0,3}=+[ \t]*$/.test(next)) headings.push({ level: 1, text: raw[i].trim(), line: i + 1 });
      else if (/^ {0,3}-+[ \t]*$/.test(next) && (i === 0 || lines[i - 1].trim() === "" || isHeadingLine(lines[i - 1])))
        headings.push({ level: 2, text: raw[i].trim(), line: i + 1 });
    }
  }
  return headings;
}

function isHeadingLine(line: string): boolean {
  return /^ {0,3}#{1,6}\s/.test(line);
}

/**
 * Text of a heading as GitHub renders it: code spans keep their content literally (including
 * `<`, `>` and `_`), while outside code links become their text and HTML tags and emphasis
 * markers go.
 */
export function headingPlainText(text: string): string {
  const parts: string[] = [];
  // Links first: their text may hold code, which would split the link.
  let rest = text.replace(LINK_OUTSIDE_CODE, (token, ...args) => {
    const { label } = args.at(-1) as { label?: string };
    return label ?? token;
  });
  for (;;) {
    const m = /(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest);
    if (!m) break;
    parts.push(plainOutsideCode(rest.slice(0, m.index)), m[2].trim());
    rest = rest.slice(m.index + m[0].length);
  }
  parts.push(plainOutsideCode(rest));
  return parts.join("");
}

function plainOutsideCode(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\*/g, "")
    .replace(/(^|\s)_+|_+(\s|$)/g, "$1$2");
}

/** GitHub's anchor slug for one heading text (without the duplicate suffix). */
export function slugify(text: string): string {
  return headingPlainText(text)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** All anchors of a document, with GitHub's `-1`, `-2` suffixes for repeated headings. */
export function anchors(md: string): Set<string> {
  const seen = new Map<string, number>();
  const result = new Set<string>();
  for (const h of parseHeadings(md)) {
    const base = slugify(h.text);
    const count = seen.get(base) ?? 0;
    const slug = count === 0 ? base : `${base}-${count}`;
    seen.set(base, count + 1);
    result.add(slug);
  }
  return result;
}

/** Anchor of each heading, in order, matching anchors(). */
export function headingAnchors(md: string): { heading: Heading; anchor: string }[] {
  const seen = new Map<string, number>();
  return parseHeadings(md).map((heading) => {
    const base = slugify(heading.text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { heading, anchor: count === 0 ? base : `${base}-${count}` };
  });
}

/** Inline links, images, and reference definitions outside code. */
export function extractLinks(md: string): Link[] {
  const links: Link[] = [];
  const lines = maskCode(md).split("\n");
  lines.forEach((line, idx) => {
    for (const m of line.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'(][^)]*)?\)/g)) {
      links.push({ target: m[1], line: idx + 1 });
    }
    // Reference definitions, but not footnotes ([^1]: text).
    const ref = /^ {0,3}\[(?!\^)[^\]]+\]:\s*<?(\S+?)>?(?:\s+.*)?$/.exec(line);
    if (ref) links.push({ target: ref[1], line: idx + 1 });
  });
  return links;
}

/** True for targets that leave the repository (URLs, mail). */
export function isExternal(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//");
}
