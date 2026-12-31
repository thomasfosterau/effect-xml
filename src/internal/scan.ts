/**
 * A hand-written scanner for the commonest XML tokens: text, start tags and
 * end tags in the data state.
 *
 * The token grammars (`tokens.ts`) are the specification; this is an
 * optimisation of them for well-formed, ASCII-named markup, never a second
 * semantics. Where it returns a token, the grammar would return the same
 * token ending at the same offset; anything else it hands back to the
 * grammar ({@link Fallback}): other markup (`<!`, `<?`), names with other
 * characters than ASCII name characters, references other than the
 * predefined and numeric ones, and every error, so the grammar reports each
 * one as it always has. `tests/scan.test.ts` holds it to that.
 *
 * It runs on the per-token path, so it is plain loops over char codes with a
 * class table, and builds the lexer's events directly (in the shape
 * `Lexer.event` gives them), with positions from the lexer's `at`.
 */
import { origin, type Span } from "../Position.ts";
import { isXmlChar } from "./entities.ts";
import * as Brand from "effect/Brand";
import type { AttrName, TagName } from "../Name.ts";
import { invalidNameAt } from "./names.ts";
import type { LexEvent } from "./lexer.ts";

/** The input does not end the token yet (partial mode): try again with more. */
export const Incomplete = 0;
/** Not a token the scanner reads: run the grammar at the same offset. */
export const Fallback = 1;

export type ScanResult = LexEvent | typeof Incomplete | typeof Fallback;

/** What the scanner reads with, and where it reports the end of each token. */
export interface Context {
  /** The named entities (the predefined ones, or a replacement table). */
  readonly entities: Record<string, string>;
  /**
   * Whether the grammars it stands in for recover (`recover: true`): then a
   * `<` that opens no markup is text, so text is read only up to a `<` that
   * does (see {@link text}).
   */
  readonly recover: boolean;
  /** The span of buffer indices `[from, to)` (the lexer's lazy spans). */
  readonly span: (from: number, to: number) => Span;
  /** Whether events have positions (without, every span is {@link NO_SPAN}). */
  readonly positions: boolean;
  /**
   * Whether to reuse the events (only without {@link positions}): each
   * token's is the scanner's own, rewritten by the next. For a caller that
   * is done with each event before it reads the next.
   */
  readonly reuse: boolean;
  /** The events {@link reuse} reuses. */
  readonly reused: Reused;
  /** Where the last token read ends, as a buffer index. */
  end: number;
  /** How many attributes the last start tag read has. */
  count: number;
  /**
   * Whether the cursor is inside the root element (or the input is content):
   * outside it a CDATA section is out of place, which the grammar reports.
   */
  inside: boolean;
  /** Names read recently (see {@link nameAt}). */
  readonly names: Array<ScannedName | undefined>;
  /**
   * For each of {@link NEEDLES}, where it next occurs in the buffer from
   * where it was last looked for (the buffer's length when it does not):
   * each is searched for once per occurrence rather than once per token.
   * Reset (see {@link resetMarks}) whenever the buffer changes.
   */
  readonly marks: Array<number>;
}

/** What {@link Context.marks} keeps track of. */
const NEEDLES = ["<", "&", "]]>"];
const M_LT = 0;
const M_AMP = 1;
const M_CDATA_END = 2;

/** Fresh {@link Context.marks}. */
export const freshMarks = (): Array<number> => NEEDLES.map(() => -1);

/** Forget the {@link Context.marks} (the buffer has changed). */
export const resetMarks = (marks: Array<number>): void => {
  marks.fill(-1);
};

/** Where needle `position` next occurs in `buf` at or after `from` (`buf.length` if nowhere). */
const mark = (buf: string, ctx: Context, position: number, from: number): number => {
  const at = ctx.marks[position] ?? -1;
  if (at >= from) return at;
  const found = buf.indexOf(NEEDLES[position] ?? "", from);
  const next = found === -1 ? buf.length : found;
  ctx.marks[position] = next;
  return next;
};

/** The span of every token read without {@link Context.positions}. */
export const NO_SPAN: Span = { start: origin, end: origin };

type Writable<T> = { -readonly [K in keyof T]: T[K] };
type Event<Tag extends LexEvent["_tag"]> = Writable<Extract<LexEvent, { readonly _tag: Tag }>>;
type Attribute = Writable<Event<"StartElement">["attributes"][number]>;

/** The span of `buf[from, to)`, or {@link NO_SPAN} without {@link Context.positions}. */
const spanOf = (ctx: Context, from: number, to: number): Span =>
  ctx.positions ? ctx.span(from, to) : NO_SPAN;

/**
 * A name the scanner read: one the tag grammars accept, so it is both a
 * {@link TagName} and an {@link AttrName} (the same name productions).
 */
type ScannedName = TagName & AttrName;
const scannedName = Brand.nominal<ScannedName>();

/** The events of a {@link Context.reuse} scanner, rewritten for each token. */
export class Reused {
  readonly text: Event<"Text"> = { data: "", span: NO_SPAN, _tag: "Text" };
  readonly end: Event<"EndElement"> = { name: scannedName(""), span: NO_SPAN, _tag: "EndElement" };
  readonly start: Event<"StartElement"> = {
    name: scannedName(""),
    attributes: [],
    selfClosing: false,
    span: NO_SPAN,
    _tag: "StartElement",
  };
  /** The attributes of a tag, by index. */
  readonly attributes: Array<Attribute> = [];
  /** Without {@link Context.reuse}: the attributes of the tag being read (copied into its event). */
  readonly pending: Array<Attribute> = [];
  /** For each count `n`, the first `n` of {@link attributes} (as a tag's list of them). */
  readonly lists: Array<ReadonlyArray<Attribute>> = [];
}

/** The size of {@link Context.names}. */
export const NAME_SLOTS = 256;

/**
 * The name `buf[from, to)`, as the same string as the last time it was read
 * where it can be: a document spells the same few names over and over, and
 * a repeated one costs no slice, and hashes (in a `Map` of names) as fast as
 * a string can.
 */
const nameAt = (buf: string, from: number, to: number, ctx: Context): ScannedName => {
  const slot =
    ((to - from) * 31 + buf.charCodeAt(from) + buf.charCodeAt(to - 1) * 7) & (NAME_SLOTS - 1);
  const known = ctx.names[slot];
  if (known !== undefined && known.length === to - from && buf.startsWith(known, from))
    return known;
  const name = scannedName(buf.slice(from, to));
  ctx.names[slot] = name;
  return name;
};

// Character classes of the ASCII range.
const NAME_START = 1;
const NAME = 2;
const WS = 4;

const classes = /*#__PURE__*/ (() => {
  const bytes = new Uint8Array(128);
  for (let code = 0; code < 128; code++) {
    const ch = String.fromCharCode(code);
    bytes[code] =
      (/[A-Za-z_:]/.test(ch) ? NAME_START | NAME : 0) |
      (/[0-9.-]/.test(ch) ? NAME : 0) |
      (" \t\n\f\r".includes(ch) ? WS : 0);
  }
  return bytes;
})();

const LT = 60;
const GT = 62;
const SLASH = 47;
const EQ = 61;
const AMP = 38;
const TAB = 9;
const LF = 10;
const QUOT = 34;
const APOS = 39;
const BANG = 33;
const QUESTION = 63;

/** Is `code` (a char code) in the class? Non-ASCII is in none. */
const is = (code: number, cls: number): boolean => code < 128 && ((classes[code] ?? 0) & cls) !== 0;

/**
 * XML whitespace as the grammars skip it (`" \t\n\f\r"`; `\r` never reaches
 * the buffer).
 */
const isWs = (code: number): boolean => code < 128 && ((classes[code] ?? 0) & WS) !== 0;

/** The value of a (hexadecimal) digit, or -1. */
const digit = (code: number, hex: boolean): number =>
  code >= 48 && code <= 57
    ? code - 48
    : hex && code >= 97 && code <= 102
      ? code - 87
      : hex && code >= 65 && code <= 70
        ? code - 55
        : -1;

/** Is `code` an ASCII letter or digit (what the strict grammar reads as an entity name)? */
const isAlnum = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/** Where the last reference {@link reference} decoded ends. */
export interface Ref {
  end: number;
}

/** `&#…;` / `&#x…;` at `index`, to an XML `Char` (§4.1). */
export const numericReference = (state: string, index: number, ref: Ref): string | undefined => {
  const hex = state.charCodeAt(index + 2) === 120; /* x */
  const digits = hex ? index + 3 : index + 2;
  let cp = 0;
  let currentDigits = digits;
  for (; currentDigits < state.length; currentDigits++) {
    const digitValue = digit(state.charCodeAt(currentDigits), hex);
    if (digitValue === -1) break;
    cp = cp * (hex ? 16 : 10) + digitValue;
    // Out of range whatever follows: the grammar reports it.
    if (cp > 0x10ffff) return undefined;
  }
  if (currentDigits === digits || state.charCodeAt(currentDigits) !== 59 /* ; */ || !isXmlChar(cp))
    return undefined;
  ref.end = currentDigits + 1;
  return String.fromCodePoint(cp);
};

/** `&name;` at `index`, from `entities`. */
export const namedReference = (
  state: string,
  index: number,
  entities: Record<string, string>,
  ref: Ref,
): string | undefined => {
  let sum = index + 1;
  while (sum < state.length && isAlnum(state.charCodeAt(sum))) sum++;
  if (sum === index + 1 || state.charCodeAt(sum) !== 59 /* ; */) return undefined;
  const name = state.slice(index + 1, sum);
  if (!Object.prototype.hasOwnProperty.call(entities, name)) return undefined;
  ref.end = sum + 1;
  return entities[name];
};

/**
 * Decode the references in `state` the predefined way: `&name;` from `entities`
 * (an ASCII-alphanumeric name, as the strict grammar reads it) and `&#…;` /
 * `&#x…;` to an XML `Char`. `undefined` for anything else (an unknown or
 * malformed reference), which the grammar then reports.
 */
const decodeRefs = (state: string, entities: Record<string, string>): string | undefined => {
  const ref: Ref = { end: 0 };
  let out = "";
  let last = 0;
  for (let index = state.indexOf("&"); index !== -1; index = state.indexOf("&", last)) {
    const decoded =
      state.charCodeAt(index + 1) === 35 /* # */
        ? numericReference(state, index, ref)
        : namedReference(state, index, entities, ref);
    if (decoded === undefined) return undefined;
    out += state.slice(last, index) + decoded;
    last = ref.end;
  }
  return out + state.slice(last);
};

/** The end of the name characters from `index`. */
const skipName = (buf: string, index: number, end: number): number => {
  let innerIndex = index;
  while (innerIndex < end && is(buf.charCodeAt(innerIndex), NAME)) innerIndex++;
  return innerIndex;
};

/** Can `code` start a name as the tag grammars read one (any non-ASCII character can)? */
const startsName = (code: number): boolean => code >= 128 || is(code, NAME_START);

/** Does a `<` followed by `code` open markup: a name, `/`, `!` or `?`? */
export const opensMarkup = (code: number): boolean =>
  startsName(code) || code === SLASH || code === BANG || code === QUESTION;

/**
 * The end of a name whose first character is at `index`, taking non-ASCII
 * characters in too. With `check`, -1 when one of those makes it no XML
 * `Name` (§2.3), as the grammar would find (a start tag's and attribute's
 * names are checked; an end tag's is matched against its start tag's).
 */
const wideName = (buf: string, index: number, end: number, check: boolean): number => {
  let sum = index + 1;
  let wide = buf.charCodeAt(index) >= 128;
  for (; sum < end; sum++) {
    const code = buf.charCodeAt(sum);
    if (code >= 128) wide = true;
    else if (!is(code, NAME)) break;
  }
  return wide && check && sum < end && invalidNameAt(buf.slice(index, sum)) !== -1 ? -1 : sum;
};

/** The end of the whitespace from `i`. */
const skipWs = (buf: string, index: number, end: number): number => {
  let innerIndex = index;
  while (innerIndex < end && isWs(buf.charCodeAt(innerIndex))) innerIndex++;
  return innerIndex;
};

/**
 * Read one XML token at `pos` in the data state, with no DTD in play: text
 * up to the next `<`, a start tag or an end tag. `partial` is whether more
 * input may follow `buf`.
 */
export const scanXml = (buf: string, pos: number, partial: boolean, ctx: Context): ScanResult => {
  const end = buf.length;
  const c0 = buf.charCodeAt(pos);
  if (c0 !== LT) return text(buf, pos, partial, ctx);
  if (pos + 1 >= end) return partial ? Incomplete : Fallback;
  const c1 = buf.charCodeAt(pos + 1);
  if (c1 === SLASH) return endTag(buf, pos, partial, ctx);
  if (c1 === BANG) return declaration(buf, pos, ctx);
  if (c1 === QUESTION) return processingInstruction(buf, pos, ctx);
  return startTag(buf, pos, partial, ctx);
};

/** Text up to the next `<` (or the end of a complete input). */
const text = (buf: string, pos: number, partial: boolean, ctx: Context): ScanResult => {
  const to = mark(buf, ctx, M_LT, pos);
  if (to === buf.length && partial) return Incomplete;
  return ctx.recover && to < buf.length
    ? recoveringText(buf, pos, to, partial, ctx)
    : textTo(buf, pos, to, ctx);
};

/**
 * Recovering, text up to a `<` at `to`: the text goes on past a `<` that
 * opens no markup, which the grammar reads.
 */
const recoveringText = (
  buf: string,
  pos: number,
  to: number,
  partial: boolean,
  ctx: Context,
): ScanResult => {
  if (to + 1 >= buf.length) return partial ? Incomplete : Fallback;
  return opensMarkup(buf.charCodeAt(to + 1)) ? textTo(buf, pos, to, ctx) : Fallback;
};

/** The text from `pos` to `to`, the next `<` (or the end of a complete input). */
const textTo = (buf: string, pos: number, to: number, ctx: Context): ScanResult => {
  // A `]]>` in text is an error (§2.4); the grammar reports it.
  if (mark(buf, ctx, M_CDATA_END, pos) + 3 <= to) return Fallback;
  let data = buf.slice(pos, to);
  if (mark(buf, ctx, M_AMP, pos) < to) {
    const decoded = decodeRefs(data, ctx.entities);
    if (decoded === undefined) return Fallback;
    data = decoded;
  }
  ctx.end = to;
  if (ctx.reuse) {
    const ev = ctx.reused.text;
    ev.data = data;
    return ev;
  }
  return { data, span: spanOf(ctx, pos, to), _tag: "Text" };
};

/** `</name>` or `</name   >`. */
const endTag = (buf: string, pos: number, partial: boolean, ctx: Context): ScanResult => {
  const end = buf.length;
  if (pos + 2 >= end) return partial ? Incomplete : Fallback;
  if (!startsName(buf.charCodeAt(pos + 2))) return Fallback;
  const nameEnd = wideName(buf, pos + 2, end, false);
  const index = skipWs(buf, nameEnd, end);
  if (index >= end) return partial ? Incomplete : Fallback;
  if (buf.charCodeAt(index) !== GT) return Fallback;
  ctx.end = index + 1;
  const name = nameAt(buf, pos + 2, nameEnd, ctx);
  if (ctx.reuse) {
    const ev = ctx.reused.end;
    ev.name = name;
    return ev;
  }
  return { name, span: spanOf(ctx, pos, index + 1), _tag: "EndElement" };
};

// The other markup the scanner reads: comments, CDATA sections and
// processing instructions. Where one runs past the end of the buffer, the
// grammar reads it (and waits for more input, or reports the error).

/** A comment's (or with `cdata`, a CDATA section's) `data`, as an event from `pos` to `end`. */
const markupEvent = (
  ctx: Context,
  pos: number,
  end: number,
  data: string,
  cdata: boolean,
): ScanResult => {
  ctx.end = end;
  const span = spanOf(ctx, pos, end);
  return cdata ? { data, span, _tag: "CData" } : { data, span, _tag: "Comment" };
};

/**
 * `<!--…-->` (§2.5: no `--` before the end) or `<![CDATA[…]]>` (§2.7, inside
 * the root element). Anything else after `<!` is the grammar's.
 */
const declaration = (buf: string, pos: number, ctx: Context): ScanResult => {
  if (buf.startsWith("<!--", pos)) {
    const dashes = buf.indexOf("--", pos + 4);
    if (dashes === -1 || buf.charCodeAt(dashes + 2) !== GT) return Fallback;
    return markupEvent(ctx, pos, dashes + 3, buf.slice(pos + 4, dashes), false);
  }
  if (ctx.inside && buf.startsWith("<![CDATA[", pos)) {
    const close = buf.indexOf("]]>", pos + 9);
    if (close === -1) return Fallback;
    return markupEvent(ctx, pos, close + 3, buf.slice(pos + 9, close), true);
  }
  return Fallback;
};

/** XML's `S` (§2.3): unlike the tag grammars' whitespace, no form feed. */
const isS = (code: number): boolean => code === 32 || code === TAB || code === LF || code === 13;

/**
 * Is the ASCII name `name` a `QName` (`NCName (':' NCName)?`), as the
 * grammar reads a processing instruction's target: no colon first or last,
 * and at most one?
 */
const isAsciiQName = (name: string): boolean => {
  const colon = name.indexOf(":");
  return (
    colon === -1 ||
    (colon > 0 && colon === name.lastIndexOf(":") && is(name.charCodeAt(colon + 1), NAME_START))
  );
};

/**
 * `<?target data?>` (§2.6), with an ASCII `QName` for a target other than
 * `xml` in any case (`xml` itself starts the XML declaration, the grammar's).
 */
const processingInstruction = (buf: string, pos: number, ctx: Context): ScanResult => {
  const end = buf.length;
  if (!is(buf.charCodeAt(pos + 2), NAME_START)) return Fallback;
  const targetEnd = skipName(buf, pos + 3, end);
  if (targetEnd >= end) return Fallback;
  const target = buf.slice(pos + 2, targetEnd);
  if (target.length === 3 && target.toLowerCase() === "xml") return Fallback;
  if (!isAsciiQName(target)) return Fallback;
  let from = targetEnd;
  while (from < end && isS(buf.charCodeAt(from))) from++;
  // Data only after whitespace; `?>` straight after the target ends it empty.
  if (from === targetEnd && !buf.startsWith("?>", from)) return Fallback;
  const close = buf.indexOf("?>", from);
  if (close === -1) return Fallback;
  ctx.end = close + 2;
  const data = buf.slice(from, close);
  const span = spanOf(ctx, pos, close + 2);
  return { target, data, span, _tag: "ProcessingInstruction" };
};

/** The attributes of a tag without any (never written to: events are read-only). */
const none: Array<Attribute> = [];

/** Not a number of {@link readAttributes} and {@link attributeAt}: incomplete input. */
const MORE = -1;
/** Not a number of {@link readAttributes} and {@link attributeAt}: the grammar's to read. */
const GRAMMAR = -2;

/** `<name attr="value" …>` or `/>`. */
const startTag = (buf: string, pos: number, partial: boolean, ctx: Context): ScanResult => {
  const end = buf.length;
  if (!startsName(buf.charCodeAt(pos + 1))) return Fallback;
  const nameEnd = wideName(buf, pos + 1, end, true);
  if (nameEnd === -1) return Fallback;
  if (nameEnd >= end) return partial ? Incomplete : Fallback;
  const name = nameAt(buf, pos + 1, nameEnd, ctx);
  const attributes = readAttributes(buf, nameEnd, ctx);
  if (attributes === GRAMMAR) return Fallback;
  if (attributes === MORE) return partial ? Incomplete : Fallback;
  return closeStart(buf, attributes, ctx, name, pos, partial);
};

/** The end of a start tag at `index`: `>` or `/>`. */
const closeStart = (
  buf: string,
  index: number,
  ctx: Context,
  name: ScannedName,
  pos: number,
  partial: boolean,
): ScanResult => {
  const code = buf.charCodeAt(index);
  const selfClosing = code === SLASH;
  if (selfClosing && index + 1 >= buf.length) return partial ? Incomplete : Fallback;
  // A name character the table does not cover, or attributes run together.
  if (selfClosing ? buf.charCodeAt(index + 1) !== GT : code !== GT) return Fallback;
  const after = selfClosing ? index + 2 : index + 1;
  ctx.end = after;
  const count = ctx.count;
  const { reused } = ctx;
  if (ctx.reuse) {
    const ev = reused.start;
    ev.name = name;
    ev.attributes =
      count === 0 ? none : (reused.lists[count] ??= reused.attributes.slice(0, count));
    ev.selfClosing = selfClosing;
    return ev;
  }
  return {
    name,
    attributes: count === 0 ? none : reused.pending.slice(0, count),
    selfClosing,
    span: spanOf(ctx, pos, after),
    _tag: "StartElement",
  };
};

/**
 * The attributes of a start tag from `i` (just after its name), into the
 * context ({@link Context.count} of them). Returns where the tag's `>` or
 * `/` should be, or {@link MORE} or {@link GRAMMAR}.
 */
const readAttributes = (buf: string, from: number, ctx: Context): number => {
  const end = buf.length;
  let currentFrom = from;
  let position = 0;
  ctx.count = 0;
  // Whitespace, then an attribute or the end of the tag.
  while (currentFrom < end && isWs(buf.charCodeAt(currentFrom))) {
    currentFrom = skipWs(buf, currentFrom + 1, end);
    if (currentFrom >= end) return MORE;
    const code = buf.charCodeAt(currentFrom);
    if (code === GT || code === SLASH) break;
    currentFrom = attributeAt(buf, currentFrom, ctx, position++);
    if (currentFrom < 0) return currentFrom;
  }
  ctx.count = position;
  return currentFrom >= end ? MORE : currentFrom;
};

/**
 * `name = "value"` at `start` (the first character of the name), as the
 * tag's attribute `position`. Returns the index after it, or {@link MORE} or
 * {@link GRAMMAR}.
 */
const attributeAt = (buf: string, start: number, ctx: Context, position: number): number => {
  const end = buf.length;
  if (!startsName(buf.charCodeAt(start))) return GRAMMAR;
  const nameEnd = wideName(buf, start, end, true);
  if (nameEnd === -1) return GRAMMAR;
  let index = skipWs(buf, nameEnd, end);
  if (index >= end) return MORE;
  if (buf.charCodeAt(index) !== EQ) return GRAMMAR;
  index = skipWs(buf, index + 1, end);
  if (index >= end) return MORE;
  const quote = buf.charCodeAt(index);
  if (quote !== QUOT && quote !== APOS) return GRAMMAR;
  const from = index + 1;
  const scanned = valueEnd(buf, from, quote);
  if (scanned < 0) return MORE;
  const close = Math.floor(scanned / 8);
  const flags = scanned % 8;
  const value = attributeValue(buf.slice(from, close), flags, ctx);
  if (value === undefined) return GRAMMAR;
  const name = nameAt(buf, start, nameEnd, ctx);
  if (ctx.reuse) {
    const reused = ctx.reused.attributes;
    const reusedEntry = reused[position];
    if (reusedEntry === undefined) reused[position] = { name, value, span: NO_SPAN };
    else {
      reusedEntry.name = name;
      reusedEntry.value = value;
    }
  } else {
    ctx.reused.pending[position] = { name, value, span: spanOf(ctx, start, close + 1) };
  }
  return close + 1;
};

/**
 * An attribute value from `from` to its closing `quote`: one pass, noting
 * what the value needs. Returns the index of the quote times 8 plus the
 * value's flags ({@link HAS_LT} and the rest), or -1 when the buffer ends
 * first.
 */
const valueEnd = (buf: string, from: number, quote: number): number => {
  const end = buf.length;
  let flags = 0;
  for (let index = from; index < end; index++) {
    const code = buf.charCodeAt(index);
    if (code === quote) return index * 8 + flags;
    if (code < EQ) flags |= valueFlag(code);
  }
  return -1;
};

/** The flag a character below `=` sets in an attribute value, if any. */
const valueFlag = (code: number): number =>
  code === LT ? HAS_LT : code === AMP ? HAS_REF : code === TAB || code === LF ? HAS_SPACE : 0;

/** What an attribute value has in it (see {@link attributeAt}). */
const HAS_LT = 1;
const HAS_REF = 2;
const HAS_SPACE = 4;

/**
 * The value of an attribute (`raw`, which has `flags` in it), normalized
 * (§3.3.3: literal whitespace is a space) and with its references decoded;
 * `undefined` for the grammar to read (a `<`, or a reference it does not
 * decode).
 */
const attributeValue = (raw: string, flags: number, ctx: Context): string | undefined => {
  if ((flags & HAS_LT) !== 0) return undefined;
  const spaced = (flags & HAS_SPACE) !== 0 ? raw.replace(/[\t\n]/g, " ") : raw;
  return (flags & HAS_REF) !== 0 ? decodeRefs(spaced, ctx.entities) : spaced;
};
