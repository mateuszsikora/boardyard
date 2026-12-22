import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { anchors, extractLinks, maskCode, parseHeadings, slugify } from "../lib/markdown.ts";

describe("slugify", () => {
  test("follows GitHub's anchor rules", () => {
    assert.equal(slugify("The check"), "the-check");
    assert.equal(slugify("SKIP_DOCS_CHECK works locally"), "skip_docs_check-works-locally");
    assert.equal(slugify("Tested with `node:test`, not Vitest"), "tested-with-nodetest-not-vitest");
    assert.equal(slugify("Go to docs/decisions"), "go-to-docsdecisions");
    assert.equal(slugify("U12. RFC2217 tunnel"), "u12-rfc2217-tunnel");
    assert.equal(slugify("A [link](x.md) **bold**"), "a-link-bold");
    assert.equal(slugify("Code [`a`](b.md) x"), "code-a-x");
    assert.equal(slugify("Paren [a](d(e).md) x"), "paren-a-x");
    assert.equal(slugify("[a](b(c(d)))"), "a");
    assert.equal(slugify("[a](x\\ y)"), "ax-y");
    assert.equal(slugify('[a](x "a\\"b")'), "a");
    assert.equal(slugify("[a](<b\\>c>)"), "a");
    assert.equal(slugify("[``a ] b``](x)"), "a--b");
    assert.equal(slugify("[a [b] c](x)"), "a-b-c");
    assert.equal(slugify("Call f[T](a, b)"), "call-fta-b");
    assert.equal(slugify("Code `[a](b)` x"), "code-ab-x");
    assert.equal(slugify("Two  spaces"), "two--spaces");
    assert.equal(slugify("`Map<string, Lease>` store"), "mapstring-lease-store");
    assert.equal(slugify("`_internal` helpers"), "_internal-helpers");
  });

  test("repeated headings get -1, -2 suffixes", () => {
    assert.deepEqual([...anchors("# A\n\n## A\n\n### A\n")], ["a", "a-1", "a-2"]);
  });
});

describe("maskCode and parseHeadings", () => {
  test("headings in fenced code are not headings", () => {
    const md = "# Real\n\n```\n# fake\n```\n\n~~~~\n## also fake\n~~~~\n\n## Second\n";
    assert.deepEqual(
      parseHeadings(md).map((h) => h.text),
      ["Real", "Second"],
    );
  });

  test("inline code is blanked and line numbers are kept", () => {
    const masked = maskCode("a `b` c\n``d`e`` f\n");
    assert.equal(masked.split("\n")[0], "a     c");
    assert.equal(masked.split("\n")[1].trim(), "f");
  });

  test("a comment opener inside code hides nothing", () => {
    const md =
      "Hints start with `<!--`.\n\n[kept](a.md)\n\n```html\n<!-- example\n```\n\n## Later\n\n[also kept](b.md) `-->`\n";
    assert.deepEqual(
      extractLinks(md).map((l) => l.target),
      ["a.md", "b.md"],
    );
    assert.deepEqual(
      parseHeadings(md).map((h) => h.text),
      ["Later"],
    );
  });

  test("HTML comments are masked", () => {
    assert.deepEqual(
      extractLinks("<!-- [x](missing.md)\n[y](also.md) -->\n[z](real.md)\n").map((l) => l.target),
      ["real.md"],
    );
  });

  test("a horizontal rule after a blank line is not a setext heading", () => {
    assert.deepEqual(
      parseHeadings("Text\n\n---\n\nMore\n").map((h) => h.text),
      [],
    );
  });
});

describe("extractLinks", () => {
  test("finds inline links, images and reference definitions outside code", () => {
    const links = extractLinks('See [a](a.md#x) and ![i](img.png "t").\n\n[ref]: ../b.md\n\n`[no](c.md)`\n');
    assert.deepEqual(
      links.map((l) => [l.target, l.line]),
      [
        ["a.md#x", 1],
        ["img.png", 1],
        ["../b.md", 3],
      ],
    );
  });

  test("footnote definitions are not links", () => {
    assert.deepEqual(extractLinks("Text.[^1]\n\n[^1]: Measured on the RPi.\n"), []);
  });
});
