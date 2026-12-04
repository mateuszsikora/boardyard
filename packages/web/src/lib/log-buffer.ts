// The lines of the serial preview (plan U25; docs/features/web-ui-technical.md): the board's text as it arrives in
// preview frames, cut into lines, each with the RPi time of its first byte. ANSI colour codes (SGR) become styles
// instead of escape characters, other escape sequences are dropped, and a carriage return that is not part of a
// line ending makes the next text replace the current line, so a progress bar redrawn with `\r` stays one line.

/** How a run of text looks: what the SGR codes before it set. */
export type SpanStyle = {
  readonly fg?: string;
  readonly bg?: string;
  readonly bold?: boolean;
  readonly dim?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
};

export type Span = { text: string; style: SpanStyle | null };

/** One line of the preview: `at` is the RPi time of its first byte (of the text that replaced it, after `\r`). */
export type LogLine = { readonly id: number; at: string; spans: Span[]; text: string };

/** The 16 colours of SGR 30–37 and 90–97 (and the first 16 of the 256), as a terminal on a dark background shows them. */
export const ANSI_COLORS: readonly string[] = [
  "#000000",
  "#cd3131",
  "#0dbc79",
  "#e5e510",
  "#2472c8",
  "#bc3fbc",
  "#11a8cd",
  "#e5e5e5",
  "#666666",
  "#f14c4c",
  "#23d18b",
  "#f5f543",
  "#3b8eea",
  "#d670d6",
  "#29b8db",
  "#ffffff",
];

/** Colour `n` of the 256-colour palette (SGR 38;5;n and 48;5;n). */
export function color256(n: number): string {
  if (n < 16) return ANSI_COLORS[n] ?? ANSI_COLORS[7] ?? "#e5e5e5";
  if (n < 232) {
    const index = n - 16;
    const level = (value: number) => (value === 0 ? 0 : 55 + value * 40);
    const r = level(Math.floor(index / 36));
    const g = level(Math.floor(index / 6) % 6);
    const b = level(index % 6);
    return `rgb(${r}, ${g}, ${b})`;
  }
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

type MutableStyle = { -readonly [K in keyof SpanStyle]: SpanStyle[K] };

/** Applies one SGR sequence's parameters (`0;32`, `38;5;208`, `` for a reset) to `style`. */
export function applySgr(style: MutableStyle, params: string): MutableStyle {
  const codes = params === "" ? [0] : params.split(/[;:]/).map((part) => (part === "" ? 0 : Number(part)));
  let next: MutableStyle = { ...style };
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i] ?? 0;
    if (code === 0) next = {};
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) delete next.italic;
    else if (code === 24) delete next.underline;
    else if (code >= 30 && code <= 37) next.fg = ANSI_COLORS[code - 30] as string;
    else if (code >= 90 && code <= 97) next.fg = ANSI_COLORS[code - 90 + 8] as string;
    else if (code === 39) delete next.fg;
    else if (code >= 40 && code <= 47) next.bg = ANSI_COLORS[code - 40] as string;
    else if (code >= 100 && code <= 107) next.bg = ANSI_COLORS[code - 100 + 8] as string;
    else if (code === 49) delete next.bg;
    else if (code === 38 || code === 48) {
      const key = code === 38 ? "fg" : "bg";
      if (codes[i + 1] === 5 && codes[i + 2] !== undefined) {
        next[key] = color256(codes[i + 2] as number);
        i += 2;
      } else if (codes[i + 1] === 2 && codes[i + 4] !== undefined) {
        next[key] = `rgb(${codes[i + 2]}, ${codes[i + 3]}, ${codes[i + 4]})`;
        i += 4;
      }
    }
  }
  return next;
}

const sameStyle = (a: SpanStyle | null, b: SpanStyle | null): boolean => {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline
  );
};

/** The most lines the preview keeps; older ones are dropped. */
export const MAX_PREVIEW_LINES = 10_000;

/** Text without a line ending longer than this (binary output) is cut into lines of this length. */
export const MAX_LINE_LENGTH = 4_000;

/**
 * The preview's lines, filled with `push` and read through `lines` and `lastId`. Listeners hear about changes at
 * most once per `notifyMs`, so a board that prints fast re-renders the view a few times per second, not per frame.
 */
export class LogBuffer {
  readonly #maxLines: number;
  readonly #maxLineLength: number;
  readonly #notifyMs: number;
  readonly #listeners = new Set<() => void>();
  #lines: LogLine[] = [];
  /** What `lines` answers: a copy taken at each announced change, which later pushes never touch. */
  #view: readonly LogLine[] = [];
  #nextId = 1;
  /** Whether the last line still takes text (no line ending yet). */
  #open = false;
  /** A `\r` was read and the next character decides: `\n` ends the line, anything else replaces it. */
  #carriageReturn = false;
  /** An escape sequence cut by the end of a frame. */
  #escape = "";
  #style: MutableStyle = {};
  #version = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: { maxLines?: number; maxLineLength?: number; notifyMs?: number } = {}) {
    this.#maxLines = options.maxLines ?? MAX_PREVIEW_LINES;
    this.#maxLineLength = options.maxLineLength ?? MAX_LINE_LENGTH;
    this.#notifyMs = options.notifyMs ?? 50;
  }

  /** The lines, oldest first. The same array until the next change is announced, and never changed after. */
  get lines(): readonly LogLine[] {
    return this.#view;
  }

  /** The ID of the newest line, 0 before the first; IDs increase and are never reused. */
  get lastId(): number {
    return this.#nextId - 1;
  }

  /** Changes with every announced change, for useSyncExternalStore. */
  version = (): number => this.#version;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Adds the board's text read at `at`. */
  push(at: string, text: string): void {
    let input = this.#escape + text;
    this.#escape = "";
    let i = 0;
    while (i < input.length) {
      const char = input[i] as string;
      if (char === "\u001b") {
        const end = escapeEnd(input, i);
        if (end === null) {
          this.#escape = input.slice(i);
          input = "";
          break;
        }
        const sequence = input.slice(i, end);
        // `ESC [ <params> m`: Select Graphic Rendition, the colours; every other sequence is dropped.
        if (sequence[1] === "[" && sequence.endsWith("m") && /^[\d;:]*$/.test(sequence.slice(2, -1))) {
          this.#style = applySgr(this.#style, sequence.slice(2, -1));
        }
        i = end;
        continue;
      }
      if (char === "\n") {
        this.#carriageReturn = false;
        if (!this.#open) this.#start(at);
        this.#open = false;
        i++;
        continue;
      }
      if (char === "\r") {
        this.#carriageReturn = true;
        i++;
        continue;
      }
      // Other control characters (NUL, backspace, bell) have no place in a log line.
      if (char < " " && char !== "\t") {
        i++;
        continue;
      }
      let end = i + 1;
      while (end < input.length && (input[end] as string) >= " " && input[end] !== "\u001b") end++;
      this.#append(at, input.slice(i, end));
      i = end;
    }
    this.#changed();
  }

  /** Forgets every line, e.g. when the owner clears the view. */
  clear(): void {
    this.#lines = [];
    this.#open = false;
    this.#carriageReturn = false;
    this.#changed();
  }

  /** Announces now what `push` would announce within `notifyMs`; tests call it. */
  flush(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#version++;
    this.#view = [...this.#lines];
    for (const listener of this.#listeners) listener();
  }

  #start(at: string): LogLine {
    const line: LogLine = { id: this.#nextId++, at, spans: [], text: "" };
    this.#lines.push(line);
    if (this.#lines.length > this.#maxLines) this.#lines.splice(0, this.#lines.length - this.#maxLines);
    this.#open = true;
    return line;
  }

  #append(at: string, text: string): void {
    let line = this.#open ? this.#lines[this.#lines.length - 1] : undefined;
    if (line !== undefined && this.#carriageReturn) {
      line.spans = [];
      line.text = "";
      line.at = at;
    }
    this.#carriageReturn = false;
    if (line === undefined) line = this.#start(at);
    let rest = text;
    while (rest.length > 0) {
      const room = this.#maxLineLength - line.text.length;
      if (room <= 0) {
        this.#open = false;
        line = this.#start(at);
        continue;
      }
      const piece = rest.slice(0, room);
      rest = rest.slice(room);
      const style = Object.keys(this.#style).length === 0 ? null : { ...this.#style };
      const last = line.spans[line.spans.length - 1];
      if (last !== undefined && sameStyle(last.style, style)) last.text += piece;
      else line.spans.push({ text: piece, style });
      line.text += piece;
    }
  }

  #changed(): void {
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.flush();
    }, this.#notifyMs);
  }
}

/**
 * The index after the escape sequence that starts at `start`, or null when `input` ends inside it: CSI
 * (`ESC [ … final`), OSC (`ESC ] … BEL` or `ESC ] … ESC \`), or `ESC` and one character.
 */
function escapeEnd(input: string, start: number): number | null {
  const kind = input[start + 1];
  if (kind === undefined) return null;
  if (kind === "[") {
    for (let i = start + 2; i < input.length; i++) {
      const code = input.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) return i + 1;
    }
    return null;
  }
  if (kind === "]") {
    for (let i = start + 2; i < input.length; i++) {
      if (input[i] === "\u0007") return i + 1;
      if (input[i] === "\u001b" && input[i + 1] === "\\") return i + 2;
    }
    return null;
  }
  return start + 2;
}
