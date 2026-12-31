/**
 * Generated XML documents for the differential tests: well-formed elements
 * (attributes, references, ASCII and non-ASCII names, markup around the
 * root) with near misses spliced in, from a seed so a failure reproduces.
 * The near misses include what `recover: true` reads (a stray `<`, an `&`
 * that starts no reference, unquoted and valueless attributes, `</` without
 * a name).
 */
import * as Array from "effect/Array";

/** A deterministic generator (mulberry32), so a failure reproduces. */
const random = (seed: number) => {
  let currentSeed = seed;
  return (): number => {
    currentSeed = (currentSeed + 0x6d2b79f5) | 0;
    let product = Math.imul(currentSeed ^ (currentSeed >>> 15), 1 | currentSeed);
    product = (product + Math.imul(product ^ (product >>> 7), 61 | product)) ^ product;
    return ((product ^ (product >>> 14)) >>> 0) / 4294967296;
  };
};

/** Pieces that make up tags, text and their near misses. */
const pieces = [
  "<",
  ">",
  "/",
  "</",
  "/>",
  "a",
  "b:c",
  "x1",
  "_",
  "-",
  ".",
  "9",
  "é",
  "\u{1F600}",
  " ",
  "\t",
  "\n",
  "\r\n",
  "\f",
  "=",
  '"',
  "'",
  "&",
  "amp;",
  "&lt;",
  "&gt;",
  "&quot;",
  "&apos;",
  "&#65;",
  "&#x41;",
  "&#X41;",
  "&#0;",
  "&#x110000;",
  "&#99999999999;",
  "&nope;",
  "&a-b;",
  "]]>",
  "]]",
  "<!--c-->",
  "<!---->",
  "<!--->",
  "<!-- a -- b -->",
  "<!-- a --->",
  "<!--",
  "<!-",
  "<!x",
  "<?pi x?>",
  "<?pi?>",
  "<?pi\t \n x ?>",
  "<?pi\fx?>",
  "<?pix?>",
  "<?xml-stylesheet href='a'?>",
  "<?xml version='1.0'?>",
  "<?XmL x?>",
  "<?é x?>",
  // Targets that are `Name`s but not `QName`s, which the grammar rejects.
  "<?p: x?>",
  "<?a:b:c?>",
  "<?:p?>",
  "<?p:x y?>",
  "<?",
  "?>",
  "<![CDATA[x]]>",
  "<![CDATA[]]>",
  "<![CDATA[a]]b]]>",
  "<![CDATA[",
  "<![cdata[x]]>",
  "text",
  "\u0001",
  // What recovery reads.
  "< ",
  "a < b",
  "<=",
  "AT&T ",
  "&nbsp;",
  "&;",
  "&#xZZ;",
  "&#65",
  "</ x>",
  "</>",
  "<a x=1>",
  "<a x=1 y z='<&'/>",
  "<a x='1'y='2' / >",
  "<a 1x=2>",
  "</a junk>",
];

const pick = <A>(next: () => number, items: ReadonlyArray<A>): A =>
  Array.getUnsafe(items, Math.floor(next() * items.length));

/** A well-formed element, with attributes, text and references. */
const element = (next: () => number): string => {
  // ASCII names, names with non-ASCII characters, and now and then a name
  // a non-ASCII character unmakes.
  const name = (): string =>
    next() < 0.9
      ? pick(next, ["a", "row", "x:c", "v_1", "a.b-c", "日本", "é", "x·y", "a\u0300", "ü:ß"])
      : pick(next, ["\u00d7", "a\u00d7", "\u{1F600}", "\uD800"]);
  // Mostly valid values, and the ones the grammar rejects.
  const value = (): string =>
    next() < 0.85
      ? pick(next, ["", "1", "a&amp;b", "x\ty", "&#x41;", "q'q", "\n", "é"])
      : pick(next, ["a<b", "&nope;", "&#0;", "&#X41;", "&", "&amp", "]]>"]);
  const attrs = Array.makeBy(Math.floor(next() * 3), (index) => {
    const query = next() < 0.5 ? '"' : "'";
    const replaceAllText = value().replaceAll(query, "");
    return `${next() < 0.2 ? "\n" : " "}${name()}${index}${next() < 0.2 ? " = " : "="}${query}${replaceAllText}${query}`;
  }).join("");
  const nameText = name();
  return next() < 0.3
    ? `<${nameText}${attrs}${next() < 0.5 ? " " : ""}/>`
    : `<${nameText}${attrs}>${next() < 0.5 ? "t &lt; u\r\n" : ""}</${nameText}${next() < 0.2 ? "  " : ""}>`;
};

/** Documents: well-formed elements with near misses spliced in now and then. */
export const documents = (seed: number, count: number): ReadonlyArray<string> => {
  const next = random(seed);
  return Array.makeBy(count, (index) => {
    const body = Array.makeBy(1 + Math.floor(next() * 6), () =>
      next() < 0.6 ? element(next) : pick(next, pieces),
    ).join("");
    // Every fourth one is well-formed, so the failures don't hide the rest;
    // some have markup before and after the root element.
    const prolog =
      index % 3 === 0
        ? pick(next, [
            "<?pi x?>",
            "<!-- c -->\n",
            "<![CDATA[x]]>",
            " ",
            '<?xml version="1.0"?>\n',
            "<!DOCTYPE root>\n",
            ' <?xml version="1.0"?>',
            "x",
            "&amp;",
          ])
        : "";
    const epilog =
      index % 5 === 0
        ? pick(next, ["<!-- e -->", "<?pi?>", "\n", "<![CDATA[y]]>", "<!DOCTYPE r>"])
        : "";
    return index % 4 === 0
      ? `${prolog}<root>${Array.makeBy(4, () => element(next)).join("")}</root>${epilog}`
      : `${prolog}<root>${body}</root>${epilog}`;
  });
};
