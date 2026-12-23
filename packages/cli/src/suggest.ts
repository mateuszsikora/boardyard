// The suggestion for a mistyped command: `by flsh` answers `Did you mean flash?`. Documented in
// docs/features/cli-technical.md.

/** How many characters to insert, delete, replace or swap with their neighbour to turn `a` into `b`. */
function editDistance(a: string, b: string): number {
  const rows: number[][] = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  const at = (i: number, j: number) => rows[i]?.[j] ?? 0;
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    rows.push(row);
    for (let j = 1; j <= b.length; j++) {
      const replaced = at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1);
      row.push(Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, replaced));
      if (i === 1 || j === 1) continue;
      // The last two characters swapped, with whatever was typed or left out between them.
      const p = a.lastIndexOf(b[j - 1] ?? "", i - 2);
      const q = b.lastIndexOf(a[i - 1] ?? "", j - 2);
      if (p !== -1 && q !== -1) row[j] = Math.min(at(i, j), at(p, q) + (i - p - 2) + 1 + (j - q - 2));
    }
  }
  return at(a.length, b.length);
}

/**
 * The `names` closest to the mistyped `text`, several when they are equally close; none when even the closest differs
 * in more than one character, or two when `text` has more than six, as another word does (`detach` is not `attach`).
 */
export function closest(text: string, names: readonly string[]): string[] {
  const limit = text.length > 6 ? 2 : 1;
  // Longer than any name can be with that many edits; also keeps the table small for a pasted text.
  if (text.length - limit > Math.max(...names.map((name) => name.length))) return [];
  const distances = names.map((name) => ({ name, distance: editDistance(text.toLowerCase(), name) }));
  const best = Math.min(limit, ...distances.map((each) => each.distance));
  return distances.filter((each) => each.distance === best).map((each) => each.name);
}
