/**
 * WHATWG HTML tree construction.
 *
 * The HTML parsing algorithm on top of the lenient tokenizer: implicit
 * `html`/`head`/`body` insertion, every insertion mode (tables with foster
 * parenting, select, template, frameset), the stack of open elements, the list
 * of active formatting elements, the **adoption agency algorithm** for misnested
 * formatting tags (`<b>1<i>2</b>3</i>` → `<b>1<i>2</i></b><i>3</i>`), foreign
 * (SVG / MathML) content and quirks-mode detection. The html5lib
 * tree-construction suite is the conformance gate (`tests/conformance.test.ts`).
 *
 * Tree construction needs *mutable* elements (the adoption agency algorithm
 * and foster parenting reparent and clone them), so elements are built as an
 * internal mutable tree with parent pointers and converted to the immutable
 * {@link HtmlElement}s at the end. Everything else (attributes, text,
 * comments, the DOCTYPE) is built as its final node straight away. The result
 * is the HTML DOM of `./Node.ts`; `Html.toXml` converts it to the XML DOM.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import type { LimitExceeded, SaxError } from "../Error.ts";
import { defaultLimits, resolveLimits, type Limits } from "../Limits.ts";
import { origin, type Span } from "../Position.ts";
import { type ResolvedOptions, resolveSaxOptions, type SaxEvent } from "../Sax.ts";
import { convert as convertLexEvent } from "../internal/convert.ts";
import { depthExceeded, Guard } from "../internal/guard.ts";
import { withCurrentLimits } from "../internal/limits.ts";
import * as Nodes from "../internal/nodes.ts";
import { acceptAll, tryDrive } from "../internal/unwind.ts";
import { isFault, type LexEvent, Lexer } from "../internal/lexer.ts";
import {
  type HtmlAttribute,
  type HtmlDoctype,
  type HtmlDocument,
  type HtmlDocumentMode,
  type HtmlElement,
  type HtmlNamespace,
  type HtmlNode,
  isHtmlElement,
} from "./Node.ts";
import { rawTextElements, rcdataElements, voidElements } from "./Tokenizer.ts";
import {
  adjustForeignAttrs,
  FOREIGN_BREAKOUT as FOREIGN_BREAKOUT_TAGS,
  MATHML_TEXT_IP as MATHML_TEXT_IP_TAGS,
  svgTagName,
} from "../internal/foreign.ts";
import { HTML_NS, MATHML_NS, SVG_NS } from "./Namespaces.ts";
import { TagCounts, flagsOf, tagFlags, tagSet, union } from "../internal/tagSet.ts";

// -----------------------------------------------------------------------------
// Mutable working DOM
// -----------------------------------------------------------------------------

/**
 * An element of the working tree. Its attributes and leaf children are
 * already the final, immutable nodes (no algorithm step changes them; a text
 * node that grows is replaced), so only elements are converted at the end.
 */
interface MElement {
  readonly _tag: "MElement";
  name: string;
  /** Element namespace URI (HTML by default; SVG/MathML for foreign content). */
  ns: string;
  /** The tag-category flags of `name` (see `tagFlagsOf`), looked up once. */
  readonly flags: number;
  attrs: Array<HtmlAttribute>;
  children: Array<MNode>;
  /** Per-node working state, `null` at the top, as `current` (see there). */
  parent: MElement | null;
}

/**
 * A node of the working tree: a working element, or a final node, which has
 * no parent pointer. During construction the final nodes are leaves (text and
 * comments); {@link freeze} replaces each working element with its final
 * {@link HtmlElement} in place.
 */
type MNode = MElement | HtmlNode;

const mkElement = (name: string, attrs: Array<HtmlAttribute>, ns: string = HTML_NS): MElement => ({
  _tag: "MElement",
  name,
  ns,
  flags: tagFlagsOf(name),
  attrs,
  children: [],
  parent: null,
});

const isElementNode = (node: MNode): node is MElement => node._tag === "MElement";

/** Are all of `children` final nodes (none a working element)? */
const isFrozen = (children: ReadonlyArray<MNode>): children is ReadonlyArray<HtmlNode> =>
  !Arr.some(children, isElementNode);

const detach = (node: MElement): void => {
  const p = node.parent;
  if (p === null) return;
  const i = p.children.indexOf(node);
  if (i !== -1) p.children.splice(i, 1);
  node.parent = null;
};

const appendChild = (parent: MElement, node: MNode): void => {
  if (isElementNode(node)) {
    detach(node);
    node.parent = parent;
  }
  parent.children.push(node);
};

const insertBefore = (parent: MElement, node: MNode, ref: MNode): void => {
  if (isElementNode(node)) detach(node);
  const idx = parent.children.indexOf(ref);
  if (idx === -1) parent.children.push(node);
  else parent.children.splice(idx, 0, node);
  if (isElementNode(node)) node.parent = parent;
};

// -----------------------------------------------------------------------------
// Element categories
// -----------------------------------------------------------------------------

// The public element-category sets, as lookup tables.
const VOID_TAGS = union(voidElements);
const RAW_TEXT_TAGS = union(rawTextElements);
const RCDATA_TAGS = union(rcdataElements);

const FORMATTING_TAGS = tagSet(
  "a",
  "b",
  "big",
  "code",
  "em",
  "font",
  "i",
  "nobr",
  "s",
  "small",
  "strike",
  "strong",
  "tt",
  "u",
);

// "Special" category (subset sufficient for the supported subset; table/foreign
// members are included so scope checks behave even though those modes are lenient).
const SPECIAL_TAGS = tagSet(
  "address",
  "applet",
  "area",
  "article",
  "aside",
  "base",
  "basefont",
  "bgsound",
  "blockquote",
  "body",
  "br",
  "button",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dir",
  "div",
  "dl",
  "dt",
  "embed",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hgroup",
  "hr",
  "html",
  "iframe",
  "img",
  "input",
  "keygen",
  "li",
  "link",
  "listing",
  "main",
  "marquee",
  "menu",
  "meta",
  "nav",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "ol",
  "p",
  "param",
  "plaintext",
  "pre",
  "script",
  "section",
  "select",
  "source",
  "style",
  "summary",
  "table",
  "tbody",
  "td",
  "template",
  "textarea",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
  "wbr",
  "xmp",
);

const HEADINGS_TAGS = tagSet("h1", "h2", "h3", "h4", "h5", "h6");

// Metadata start tags processed with the "in head" rules from (almost) any mode.
const HEAD_CONTENT_TAGS = tagSet(
  "base",
  "basefont",
  "bgsound",
  "link",
  "meta",
  "title",
  "noframes",
  "style",
  "script",
);

// "in body" end tags that close a block element in scope (generate implied end
// tags, then pop up to and including the named element).
const BLOCK_END_TAGS = tagSet(
  "address",
  "article",
  "aside",
  "blockquote",
  "button",
  "center",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "header",
  "hgroup",
  "listing",
  "main",
  "menu",
  "nav",
  "ol",
  "pre",
  "section",
  "summary",
  "ul",
);

// Block start tags that insert without reconstructing the active formatting
// elements (their <p>/list-item/heading closing has already run by this point).
const BLOCK_INSERT_TAGS = tagSet(
  "address",
  "article",
  "aside",
  "blockquote",
  "center",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "header",
  "hgroup",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "section",
  "summary",
  "ul",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "listing",
  "plaintext",
  "li",
  "dd",
  "dt",
);

// Tags that close an open <p> in button scope when started: the block
// insertions plus the ones that insert with their own handling.
const CLOSES_P_TAGS = union(BLOCK_INSERT_TAGS, ["hr", "table", "xmp"]);

// Public identifier prefixes that put the document into quirks mode
// (WHATWG "the initial insertion mode"), lowercased: the match is ASCII
// case-insensitive.
const QUIRKY_PUBLIC_PREFIXES = [
  "+//silmaril//dtd html pro v0r11 19970101//",
  "-//as//dtd html 3.0 aswedit + extensions//",
  "-//advasoft ltd//dtd html 3.0 aswedit + extensions//",
  "-//ietf//dtd html 2.0 level 1//",
  "-//ietf//dtd html 2.0 level 2//",
  "-//ietf//dtd html 2.0 strict level 1//",
  "-//ietf//dtd html 2.0 strict level 2//",
  "-//ietf//dtd html 2.0 strict//",
  "-//ietf//dtd html 2.0//",
  "-//ietf//dtd html 2.1e//",
  "-//ietf//dtd html 3.0//",
  "-//ietf//dtd html 3.2 final//",
  "-//ietf//dtd html 3.2//",
  "-//ietf//dtd html 3//",
  "-//ietf//dtd html level 0//",
  "-//ietf//dtd html level 1//",
  "-//ietf//dtd html level 2//",
  "-//ietf//dtd html level 3//",
  "-//ietf//dtd html strict level 0//",
  "-//ietf//dtd html strict level 1//",
  "-//ietf//dtd html strict level 2//",
  "-//ietf//dtd html strict level 3//",
  "-//ietf//dtd html strict//",
  "-//ietf//dtd html//",
  "-//metrius//dtd metrius presentational//",
  "-//microsoft//dtd internet explorer 2.0 html strict//",
  "-//microsoft//dtd internet explorer 2.0 html//",
  "-//microsoft//dtd internet explorer 2.0 tables//",
  "-//microsoft//dtd internet explorer 3.0 html strict//",
  "-//microsoft//dtd internet explorer 3.0 html//",
  "-//microsoft//dtd internet explorer 3.0 tables//",
  "-//netscape comm. corp.//dtd html//",
  "-//netscape comm. corp.//dtd strict html//",
  "-//o'reilly and associates//dtd html 2.0//",
  "-//o'reilly and associates//dtd html extended 1.0//",
  "-//o'reilly and associates//dtd html extended relaxed 1.0//",
  "-//sq//dtd html 2.0 hotmetal + extensions//",
  "-//softquad software//dtd hotmetal pro 6.0::19990601::extensions to html 4.0//",
  "-//softquad//dtd hotmetal pro 4.0::19971010::extensions to html 4.0//",
  "-//spyglass//dtd html 2.0 extended//",
  "-//sun microsystems corp.//dtd hotjava html//",
  "-//sun microsystems corp.//dtd hotjava strict html//",
  "-//w3c//dtd html 3 1995-03-24//",
  "-//w3c//dtd html 3.2 draft//",
  "-//w3c//dtd html 3.2 final//",
  "-//w3c//dtd html 3.2//",
  "-//w3c//dtd html 3.2s draft//",
  "-//w3c//dtd html 4.0 frameset//",
  "-//w3c//dtd html 4.0 transitional//",
  "-//w3c//dtd html experimental 19960712//",
  "-//w3c//dtd html experimental 970421//",
  "-//w3c//dtd w3 html//",
  "-//w3o//dtd w3 html 3.0//",
  "-//webtechs//dtd mozilla html 2.0//",
  "-//webtechs//dtd mozilla html//",
];

const HTML401_FRAMESET = "-//w3c//dtd html 4.01 frameset//";
const HTML401_TRANSITIONAL = "-//w3c//dtd html 4.01 transitional//";

/** A DOCTYPE identifier as a lexer event (`null` when absent) or a SAX event has it. */
const identifier = (id: Option.Option<string> | string | null): Option.Option<string> =>
  Option.isOption(id) ? id : Option.fromNullOr(id);

/**
 * The document mode a DOCTYPE sets (WHATWG "the initial insertion mode").
 */
const documentModeOf = (
  forceQuirks: boolean,
  name: string,
  publicId: Option.Option<string>,
  systemId: Option.Option<string>,
): HtmlDocumentMode => {
  if (forceQuirks || name.toLowerCase() !== "html") return "quirks";
  const p = Option.getOrNull(Option.map(publicId, Str.toLowerCase));
  const s = Option.getOrNull(Option.map(systemId, Str.toLowerCase));
  if (
    p === "-//w3o//dtd w3 html strict 3.0//en//" ||
    p === "-/w3c/dtd html 4.0 transitional/en" ||
    p === "html" ||
    s === "http://www.ibm.com/data/dtd/v11/ibmxhtml1-transitional.dtd"
  ) {
    return "quirks";
  }
  if (p === null) return "no-quirks";
  if (Arr.some(QUIRKY_PUBLIC_PREFIXES, (prefix) => p.startsWith(prefix))) return "quirks";
  const html401 = p.startsWith(HTML401_FRAMESET) || p.startsWith(HTML401_TRANSITIONAL);
  if (html401 && s === null) return "quirks";
  if (
    html401 ||
    p.startsWith("-//w3c//dtd xhtml 1.0 frameset//") ||
    p.startsWith("-//w3c//dtd xhtml 1.0 transitional//")
  ) {
    return "limited-quirks";
  }
  return "no-quirks";
};

// Scope stop sets.
const DEFAULT_SCOPE_TAGS = tagSet(
  "applet",
  "caption",
  "html",
  "table",
  "td",
  "th",
  "marquee",
  "object",
  "template",
  // Foreign scope markers (MathML text integration points + SVG integration points).
  "mi",
  "mo",
  "mn",
  "ms",
  "mtext",
  "annotation-xml",
  "foreignObject",
  "desc",
  "title",
);
const BUTTON_SCOPE_TAGS = union(DEFAULT_SCOPE_TAGS, ["button"]);
const LIST_ITEM_SCOPE_TAGS = union(DEFAULT_SCOPE_TAGS, ["ol", "ul"]);
// Adoption-agency scope: a <select> ancestor bounds formatting-element adoption.
const AAA_SCOPE_TAGS = union(DEFAULT_SCOPE_TAGS, ["select"]);

// Tags whose end tags trigger generate-implied-end-tags.
const IMPLIED_END_TAGS = tagSet(
  "dd",
  "dt",
  "li",
  "optgroup",
  "option",
  "p",
  "rb",
  "rp",
  "rt",
  "rtc",
);
// The "thoroughly" variant additionally pops table-section and caption elements.
const IMPLIED_END_THOROUGH_TAGS = union(
  IMPLIED_END_TAGS,
  tagSet("caption", "colgroup", "tbody", "td", "tfoot", "th", "thead", "tr"),
);

// Table scoping / context sets.
const TABLE_SCOPE_TAGS = tagSet("html", "table", "template");
const TABLE_CONTEXT_TAGS = tagSet("table", "template", "html");
const TABLE_BODY_CONTEXT_TAGS = tagSet("tbody", "tfoot", "thead", "template", "html");
const TABLE_ROW_CONTEXT_TAGS = tagSet("tr", "template", "html");
// Table-section tags that are simply ignored when seen directly in the body.
const STRAY_TABLE_TAGS_TAGS = tagSet(
  "caption",
  "col",
  "colgroup",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "frame",
  "head",
);
// Table tags that drop the parser out of "in select in table".
const SELECT_TABLE_TAGS_TAGS = tagSet(
  "caption",
  "table",
  "tbody",
  "tfoot",
  "thead",
  "tr",
  "td",
  "th",
);
// "in body" start tags that clear the frameset-ok flag (input is conditional).
const FRAMESET_NOT_OK_TAGS = tagSet(
  "area",
  "br",
  "embed",
  "img",
  "keygen",
  "wbr",
  "hr",
  "textarea",
  "xmp",
  "iframe",
  "noembed",
  "select",
  "table",
  "applet",
  "marquee",
  "object",
  "pre",
  "listing",
  "button",
  "li",
  "dd",
  "dt",
  "plaintext",
);

// Markers in the active-formatting list are introduced by table/applet/object/
// marquee/template scoping, which is handled leniently for now; the type is kept
// so the reconstruct/push logic already accounts for them.
type Marker = { readonly marker: true };
const MARKER: Marker = { marker: true };

type FormattingEntry = MElement | Marker;
const isMarker = (entry: FormattingEntry): entry is Marker => "marker" in entry;
const isFormattingElement = (entry: FormattingEntry): entry is MElement => !isMarker(entry);

const isHtmlTemplate = (el: MElement): boolean => el.name === "template" && el.ns === HTML_NS;

// Table elements whose content is foster-parented out of the table.
const FOSTER_TARGETS_TAGS = tagSet("table", "tbody", "tfoot", "thead", "tr");

// Every category above as one bit of a tag name's flag word: a single map
// lookup per name (or none, for an open element, which carries its flags)
// answers each membership test, where the scope walks used to look a name up
// in a table per element per test.
const VOID = 1 << 0;
const RAW_TEXT = 1 << 1;
const RCDATA = 1 << 2;
const FORMATTING = 1 << 3;
const SPECIAL = 1 << 4;
const HEADINGS = 1 << 5;
const HEAD_CONTENT = 1 << 6;
const BLOCK_END = 1 << 7;
const BLOCK_INSERT = 1 << 8;
const CLOSES_P = 1 << 9;
const DEFAULT_SCOPE = 1 << 10;
const BUTTON_SCOPE = 1 << 11;
const LIST_ITEM_SCOPE = 1 << 12;
const AAA_SCOPE = 1 << 13;
const IMPLIED_END = 1 << 14;
const IMPLIED_END_THOROUGH = 1 << 15;
const TABLE_SCOPE = 1 << 16;
const TABLE_CONTEXT = 1 << 17;
const TABLE_BODY_CONTEXT = 1 << 18;
const TABLE_ROW_CONTEXT = 1 << 19;
const STRAY_TABLE_TAGS = 1 << 20;
const SELECT_TABLE_TAGS = 1 << 21;
const FRAMESET_NOT_OK = 1 << 22;
const FOSTER_TARGETS = 1 << 23;
const MATHML_TEXT_IP = 1 << 24;
const FOREIGN_BREAKOUT = 1 << 25;
const TAG_FLAGS = tagFlags([
  [VOID, VOID_TAGS],
  [RAW_TEXT, RAW_TEXT_TAGS],
  [RCDATA, RCDATA_TAGS],
  [FORMATTING, FORMATTING_TAGS],
  [SPECIAL, SPECIAL_TAGS],
  [HEADINGS, HEADINGS_TAGS],
  [HEAD_CONTENT, HEAD_CONTENT_TAGS],
  [BLOCK_END, BLOCK_END_TAGS],
  [BLOCK_INSERT, BLOCK_INSERT_TAGS],
  [CLOSES_P, CLOSES_P_TAGS],
  [DEFAULT_SCOPE, DEFAULT_SCOPE_TAGS],
  [BUTTON_SCOPE, BUTTON_SCOPE_TAGS],
  [LIST_ITEM_SCOPE, LIST_ITEM_SCOPE_TAGS],
  [AAA_SCOPE, AAA_SCOPE_TAGS],
  [IMPLIED_END, IMPLIED_END_TAGS],
  [IMPLIED_END_THOROUGH, IMPLIED_END_THOROUGH_TAGS],
  [TABLE_SCOPE, TABLE_SCOPE_TAGS],
  [TABLE_CONTEXT, TABLE_CONTEXT_TAGS],
  [TABLE_BODY_CONTEXT, TABLE_BODY_CONTEXT_TAGS],
  [TABLE_ROW_CONTEXT, TABLE_ROW_CONTEXT_TAGS],
  [STRAY_TABLE_TAGS, STRAY_TABLE_TAGS_TAGS],
  [SELECT_TABLE_TAGS, SELECT_TABLE_TAGS_TAGS],
  [FRAMESET_NOT_OK, FRAMESET_NOT_OK_TAGS],
  [FOSTER_TARGETS, FOSTER_TARGETS_TAGS],
  [MATHML_TEXT_IP, MATHML_TEXT_IP_TAGS],
  [FOREIGN_BREAKOUT, FOREIGN_BREAKOUT_TAGS],
]);

/** The category flags of a tag name. */
const tagFlagsOf = (name: string): number => flagsOf(TAG_FLAGS, name);

/** Is a tag name in any of the categories in `mask`? */
const isTag = (mask: number, name: string): boolean => (tagFlagsOf(name) & mask) !== 0;

/** Is an element's tag name (whatever its namespace) in any of the categories in `mask`? */
const isEl = (mask: number, el: MElement): boolean => (el.flags & mask) !== 0;

/** Is an element a heading (`h1`–`h6`)? */
const isHeading = (el: MElement): boolean => isEl(HEADINGS, el);
const isFosterTarget = (el: MElement): boolean => el.ns === HTML_NS && isEl(FOSTER_TARGETS, el);

/** The "appropriate place for inserting a node". */
type InsertionPlace =
  | { readonly kind: "topLevel" }
  | { readonly kind: "append"; readonly parent: MElement }
  | { readonly kind: "before"; readonly parent: MElement; readonly before: MNode };
const TOP_LEVEL: InsertionPlace = { kind: "topLevel" };
const appendTo = (parent: MElement | undefined): InsertionPlace =>
  parent === undefined ? TOP_LEVEL : { kind: "append", parent };

/** An entry of the stack of open elements together with its index. */
interface StackEntry {
  readonly el: MElement;
  readonly index: number;
}

/** Pop a stack up to and including its topmost entry satisfying `predicate` (emptying it if none does). */
const popThrough = <A>(stack: Array<A>, predicate: (entry: A) => boolean): void => {
  let i = stack.length - 1;
  for (let e = stack[i]; e !== undefined && !predicate(e); e = stack[i]) i--;
  stack.length = i < 0 ? 0 : i;
};

// -----------------------------------------------------------------------------
// The tree builder
// -----------------------------------------------------------------------------

type Mode =
  | "initial"
  | "beforeHtml"
  | "beforeHead"
  | "inHead"
  | "inHeadNoscript"
  | "afterHead"
  | "inBody"
  | "inTable"
  | "inTableBody"
  | "inRow"
  | "inCell"
  | "inCaption"
  | "inColumnGroup"
  | "inSelect"
  | "inSelectInTable"
  | "inTemplate"
  | "inFrameset"
  | "afterFrameset"
  | "afterAfterFrameset"
  | "afterBody"
  | "afterAfterBody";

/** A table with one entry per insertion mode. */
type ModeTable<A> = { readonly [M in Mode]: A };

/** The template insertion mode a start tag switches to in "in template". */
const templateModeForStart = (name: string): Mode => {
  if (
    name === "caption" ||
    name === "colgroup" ||
    name === "tbody" ||
    name === "tfoot" ||
    name === "thead"
  ) {
    return "inTable";
  }
  if (name === "col") return "inColumnGroup";
  if (name === "tr") return "inTableBody";
  if (name === "td" || name === "th") return "inRow";
  return "inBody";
};

/** Insertion modes keyed by tag name. */
interface ModeByTag {
  readonly [tag: string]: Mode;
}

/**
 * The fixed steps of "reset the insertion mode appropriately": the mode an
 * open element of this name selects (td / th / head only when not the last
 * node of the stack).
 */
const RESET_MODES: ModeByTag = {
  td: "inCell",
  th: "inCell",
  tr: "inRow",
  tbody: "inTableBody",
  tfoot: "inTableBody",
  thead: "inTableBody",
  caption: "inCaption",
  colgroup: "inColumnGroup",
  table: "inTable",
  head: "inHead",
  body: "inBody",
};

/**
 * What the tree builder consumes: SAX events from a stream, or, in the
 * lockstep drive, the lexer's own events (the same fields, without building a
 * SAX event per token).
 */
type TreeEvent = SaxEvent | LexEvent;

/** What a tree builder is set up with besides the input. */
interface BuilderOptions {
  readonly limits?: Limits;
  /** The scripting flag: `<noscript>` content is raw text when set. */
  readonly scripting?: boolean;
}

/**
 * The context element of an HTML fragment parse: a local name and its
 * namespace (HTML unless written `svg <name>` or `math <name>`).
 *
 * @since 0.1.0
 * @category models
 */
export interface FragmentContext {
  readonly name: string;
  readonly ns: string;
}

/**
 * Read a context element as html5lib's `#document-fragment` lines and the
 * `context` option spell it: `td`, `svg path`, `math mi`. HTML names are
 * case-insensitive.
 *
 * @since 0.1.0
 * @category parsing
 */
export const parseFragmentContext = (spec: string): FragmentContext => {
  const [first = "", second] = spec.trim().split(/\s+/);
  if (second !== undefined && first.toLowerCase() === "svg") return { name: second, ns: SVG_NS };
  if (second !== undefined && first.toLowerCase() === "math") {
    return { name: second.toLowerCase(), ns: MATHML_NS };
  }
  return { name: first.toLowerCase(), ns: HTML_NS };
};

class HtmlTreeBuilder {
  private mode: Mode = "initial";
  /**
   * The stack of open elements. Read it through `open`; change it only with
   * the stack methods below (`pushStack`, `popOpen`, `truncateOpen`, …), which
   * keep {@link openNames} in step.
   */
  private readonly stack: Array<MElement> = [];
  private readonly open: ReadonlyArray<MElement> = this.stack;
  /**
   * How many open elements bear each name. A scope check for a name with no
   * open element is then O(1) instead of a walk of the whole stack, which
   * keeps a deeply nested document linear (a block start tag asks whether a
   * `p` is in button scope).
   */
  private readonly openNames = new TagCounts();
  private readonly afe: Array<FormattingEntry> = [];
  /** The stack of template insertion modes (one entry per open <template>). */
  private readonly templateModes: Array<Mode> = [];
  private readonly topLevel: Array<MNode> = [];
  private doctype: Option.Option<HtmlDoctype> = Option.none();
  private htmlEl: Option.Option<MElement> = Option.none();
  private headEl: Option.Option<MElement> = Option.none();
  private bodyEl: Option.Option<MElement> = Option.none();
  /** When set, insertions are foster-parented out of an open table. */
  private foster = false;
  /** Self-closing flag of the start tag currently being processed. */
  private selfClosing = false;
  /** The frameset-ok flag: whether a <frameset> may still replace the body. */
  private framesetOk = true;
  /** Set after <pre>/<listing>/<textarea>: a single leading newline is dropped. */
  private ignoreLeadingNewline = false;
  /** The form element pointer (at most one open form outside templates). */
  private formEl: Option.Option<MElement> = Option.none();
  /**
   * The document mode: quirks with no DOCTYPE (or a legacy one), which
   * affects e.g. whether `<table>` closes a `<p>`.
   */
  private documentMode: HtmlDocumentMode = "quirks";
  /**
   * Whether a `<selectedcontent>` was ever inserted: only then does the
   * end-of-input walk that fills them have anything to do.
   */
  private hasSelectedContent = false;
  /** Where the token being processed starts, for limit failures. */
  /** The span of the token being processed (for a depth limit error). */
  private span: Span = { start: origin, end: origin };
  private readonly limits: Limits;
  private readonly scripting: boolean;
  /** The fragment case's context element (never inserted); none for a document. */
  private readonly context: Option.Option<MElement>;

  /** `context` is the fragment parsing context element; absent for a whole document. */
  constructor(options: BuilderOptions = {}, context?: FragmentContext) {
    this.limits = options.limits ?? defaultLimits;
    this.scripting = options.scripting ?? false;
    this.context = Option.map(Option.fromUndefinedOr(context), (c) => mkElement(c.name, [], c.ns));
    if (Option.isSome(this.context)) this.startFragment(this.context.value);
  }

  /**
   * The fragment case's set-up (WHATWG "parsing HTML fragments", steps 5–11):
   * a root `html` element alone on the stack, a template insertion mode when
   * the context is a template, and the insertion mode reset from the context.
   * The document is in no-quirks mode. Unless the reset selects "before head"
   * (an `html` context), the root stands in for the body, so nothing
   * synthesizes `<head>` / `<body>` around the fragment.
   */
  private startFragment(context: MElement): void {
    const root = mkElement("html", []);
    this.topLevel.push(root);
    this.pushStack(root);
    this.htmlEl = Option.some(root);
    this.documentMode = "no-quirks";
    if (isHtmlTemplate(context)) this.templateModes.push("inTemplate");
    this.resetInsertionMode();
    if (this.mode !== "beforeHead") this.bodyEl = Option.some(root);
  }

  /** Whether `el` is the fragment root standing in for the body. */
  private isFragmentBody(el: MElement): boolean {
    return (
      Option.isSome(this.context) &&
      Option.getOrNull(this.htmlEl) === el &&
      Option.getOrNull(this.bodyEl) === el
    );
  }

  /** Whether an element of this name holds raw text (or rcdata) content. */
  private isRawTextName(name: string): boolean {
    return isTag(RAW_TEXT | RCDATA, name) || (this.scripting && name === "noscript");
  }

  // --- stack helpers -------------------------------------------------------

  // `current` and `adjustedCurrent` stay `MElement | null`: they are read
  // several times per token, and as `Option`s (an `Option.some` per read)
  // `Html.parseDocument` measured about a tenth slower (`vp run bench`).
  private get current(): MElement | null {
    return this.open.at(-1) ?? null;
  }

  /**
   * The adjusted current node: the context element when the fragment root is
   * alone on the stack, otherwise the current node.
   */
  private get adjustedCurrent(): MElement | null {
    return Option.isSome(this.context) && this.open.length === 1
      ? this.context.value
      : this.current;
  }

  /** Whether a template is open (one template insertion mode per open <template>). */
  private get templateOpen(): boolean {
    return Arr.isReadonlyArrayNonEmpty(this.templateModes);
  }

  /** The topmost HTML <template> or <table> on the stack (the foster-parenting anchor). */
  private fosterAnchor(): Option.Option<StackEntry> {
    return Arr.findLast(this.open, (el, index) =>
      isHtmlTemplate(el) || el.name === "table" ? Option.some({ el, index }) : Option.none(),
    );
  }

  /** The "appropriate place for inserting a node", honouring foster parenting. */
  private appropriatePlace(): InsertionPlace {
    // Foster parenting only applies when the current node is itself a table
    // section element; content nested in (e.g. fostered foreign) elements is
    // inserted normally even while foster parenting is enabled.
    const cur = this.current;
    if (cur === null) return TOP_LEVEL;
    if (!this.foster || !isFosterTarget(cur)) return { kind: "append", parent: cur };
    const anchor = this.fosterAnchor();
    if (Option.isNone(anchor)) return { kind: "append", parent: cur };
    const { el, index } = anchor.value;
    // A template lower than any table: foster into its contents.
    if (isHtmlTemplate(el)) return { kind: "append", parent: el };
    if (el.parent !== null) return { kind: "before", parent: el.parent, before: el };
    return appendTo(this.open[index - 1]);
  }

  /**
   * Whether the appropriate place for inserting a node is the end of the
   * current node `cur` (the usual case: no foster parenting applies), which
   * is checked without building an {@link InsertionPlace}.
   */
  private appendsTo(cur: MElement | null): cur is MElement {
    return cur !== null && !(this.foster && isFosterTarget(cur));
  }

  private insert(node: MNode): void {
    const target = this.current;
    if (this.appendsTo(target)) {
      appendChild(target, node);
      return;
    }
    const place = this.appropriatePlace();
    if (place.kind === "topLevel") {
      if (isElementNode(node)) detach(node);
      this.topLevel.push(node);
    } else if (place.kind === "append") {
      appendChild(place.parent, node);
    } else {
      insertBefore(place.parent, node, place.before);
    }
  }

  private clearStackBackTo(context: number): void {
    const open = this.open;
    let n = open.length;
    for (let el = open[n - 1]; el !== undefined && !isEl(context, el); el = open[n - 1]) n--;
    this.truncateOpen(n);
  }

  private resetInsertionMode(): void {
    this.mode = Option.getOrElse(
      Arr.findLast(this.open, (el, index) => this.resetModeAt(el, index)),
      (): Mode => "inBody",
    );
  }

  /**
   * The reset walk's step at stack entry `index`. In the fragment case the
   * walk reaches the context element in place of the root (which is last):
   * a foreign context selects nothing, a `frameset` one "in frameset".
   */
  private resetModeAt(el: MElement, index: number): Option.Option<Mode> {
    const context = index === 0 ? this.context : Option.none();
    if (Option.isNone(context)) return this.resetModeFor(el.name, index);
    if (context.value.ns !== HTML_NS) return Option.none();
    if (context.value.name === "frameset") return Option.some("inFrameset");
    return this.resetModeFor(context.value.name, index);
  }

  /** The mode the "reset the insertion mode" walk selects at stack entry `index`, if any. */
  // (`RESET_MODES` holds the fixed name → mode steps of the reset algorithm.)
  private resetModeFor(name: string, index: number): Option.Option<Mode> {
    const last = index === 0;
    if (name === "select") {
      // In a table (with no template in between), the select is "in select in table".
      const ancestor = Arr.findLast(
        Arr.take(this.open, index),
        (el) => el.name === "template" || el.name === "table",
      );
      return Option.some(
        Option.exists(ancestor, (el) => el.name === "table") ? "inSelectInTable" : "inSelect",
      );
    }
    if ((name === "td" || name === "th" || name === "head") && last) return Option.none();
    if (name === "template") return Option.some(this.templateModes.at(-1) ?? "inBody");
    if (name === "html")
      return Option.some(Option.isSome(this.headEl) ? "afterHead" : "beforeHead");
    return Option.fromNullishOr(RESET_MODES[name]);
  }

  private insertElement(name: string, attrs: Array<HtmlAttribute>, ns: string = HTML_NS): MElement {
    const el = mkElement(name, attrs, ns);
    if (name === "selectedcontent") this.hasSelectedContent = true;
    this.insert(el);
    this.pushOpen(el);
    return el;
  }

  /** Push onto the stack of open elements, throwing {@link LimitExceeded} past `maxDepth`. */
  private pushOpen(el: MElement): void {
    const over = depthExceeded(this.limits, this.open.length + 1, this.span);
    if (over !== null) throw over;
    this.pushStack(el);
  }

  private countName(name: string, by: number): void {
    this.openNames.add(name, by);
  }

  /** Push onto the stack of open elements (no depth check; see {@link pushOpen}). */
  private pushStack(el: MElement): void {
    this.stack.push(el);
    this.countName(el.name, 1);
  }

  /** Pop the current node, if any. */
  private popOpen(): void {
    const el = this.stack.pop();
    if (el !== undefined) this.countName(el.name, -1);
  }

  /** Pop the stack down to its first `n` entries. */
  private truncateOpen(n: number): void {
    const stack = this.stack;
    for (let i = stack.length - 1, el = stack[i]; i >= n && el !== undefined; el = stack[--i]) {
      this.countName(el.name, -1);
    }
    if (n < stack.length) stack.length = n < 0 ? 0 : n;
  }

  /** Remove the entry at `index`. */
  private removeOpen(index: number): void {
    const el = this.stack[index];
    if (el === undefined) return;
    this.countName(el.name, -1);
    this.stack.splice(index, 1);
  }

  /** Insert `el` at `index`, moving the entries from there up. */
  private insertOpen(index: number, el: MElement): void {
    this.stack.splice(index, 0, el);
    this.countName(el.name, 1);
  }

  /** Replace the entry at `index` with `el`. */
  private replaceOpen(index: number, el: MElement): void {
    const old = this.stack[index];
    if (old === undefined) return;
    this.countName(old.name, -1);
    this.stack[index] = el;
    this.countName(el.name, 1);
  }

  /** Pop up to and including the topmost entry satisfying `predicate` (everything if none does). */
  private popOpenThrough(predicate: (el: MElement) => boolean): void {
    const stack = this.stack;
    let i = stack.length - 1;
    for (let e = stack[i]; e !== undefined && !predicate(e); e = stack[i]) i--;
    this.truncateOpen(i);
  }

  /** Pop while the current node satisfies `predicate`. */
  private popOpenWhile(predicate: (el: MElement) => boolean): void {
    const stack = this.stack;
    let n = stack.length;
    for (let e = stack[n - 1]; e !== undefined && predicate(e); e = stack[n - 1]) n--;
    this.truncateOpen(n);
  }

  private popUntilIncluding(name: string): void {
    this.popOpenThrough((el) => el.name === name);
  }

  /** Whether an element in any of the categories `target` is in the given scope. */
  private inScope(target: number, scope: number): boolean {
    const open = this.open;
    for (let i = open.length - 1, el = open[i]; el !== undefined; el = open[--i]) {
      if (isEl(target, el)) return true;
      if (isEl(scope, el)) return false;
    }
    return false;
  }

  private hasInScope(name: string, scope: number): boolean {
    if (!this.openNames.has(name)) return false;
    const open = this.open;
    for (let i = open.length - 1, el = open[i]; el !== undefined; el = open[--i]) {
      if (el.name === name) return true;
      if (isEl(scope, el)) return false;
    }
    return false;
  }

  private generateImpliedEndTags(except?: string): void {
    this.popImplied(IMPLIED_END, except ?? "");
  }

  private generateImpliedEndTagsThoroughly(): void {
    this.popImplied(IMPLIED_END_THOROUGH, "");
  }

  /** Pop while the current node is in `implied` and is not named `except` (`""` for none). */
  private popImplied(implied: number, except: string): void {
    const open = this.open;
    let n = open.length;
    for (let el = open[n - 1]; el !== undefined; el = open[n - 1]) {
      if (el.name === except || !isEl(implied, el)) break;
      n--;
    }
    this.truncateOpen(n);
  }

  // --- active formatting elements -----------------------------------------

  private pushFormatting(el: MElement): void {
    // Noah's Ark clause: keep at most 3 equal entries since the last marker (a
    // fourth evicts the earliest of the three).
    // Walk back to the last marker counting equal entries; the third one met
    // is the earliest of the three.
    const afe = this.afe;
    let equal = 0;
    for (let i = afe.length - 1, e = afe[i]; e !== undefined; e = afe[--i]) {
      if (isMarker(e)) break;
      if (e.name === el.name && sameAttrs(e.attrs, el.attrs) && ++equal === 3) {
        afe.splice(i, 1);
        break;
      }
    }
    afe.push(el);
  }

  /** Whether an active formatting entry is a marker or an open element (where reconstruction stops). */
  private isMarkerOrOpen(e: FormattingEntry): boolean {
    return isMarker(e) || this.open.includes(e);
  }

  private reconstructFormatting(): void {
    const afe = this.afe;
    const last = afe.at(-1);
    if (last === undefined || this.isMarkerOrOpen(last)) return;
    // Rewind to the entry after the last marker / open element, then advance,
    // replacing each entry with a clone inserted at the current node.
    let start = afe.length - 1;
    for (let e = afe[start - 1]; e !== undefined && !this.isMarkerOrOpen(e); e = afe[start - 1]) {
      start--;
    }
    for (let i = start, entry = afe[i]; entry !== undefined; entry = afe[++i]) {
      if (!isMarker(entry)) afe[i] = this.insertClone(entry);
    }
  }

  /** Insert (and push) a fresh HTML element with a copy of `el`'s name and attributes. */
  private insertClone(el: MElement): MElement {
    const clone = mkElement(el.name, el.attrs.slice());
    this.insert(clone);
    this.pushOpen(clone);
    return clone;
  }

  // --- entry point ---------------------------------------------------------

  /**
   * Process one event. A `switch` on the tag rather than a `$match` table:
   * this runs once per token, and `$match` is one dispatcher shared by every
   * table in the program, so its calls go megamorphic (see `vite.config.ts`).
   */
  accept(ev: TreeEvent): void {
    this.span = ev.span;
    switch (ev._tag) {
      case "Doctype":
        this.acceptDoctype(ev);
        return;
      case "Comment":
        this.acceptComment(ev);
        return;
      case "ProcessingInstruction":
        this.acceptProcessingInstruction(ev);
        return;
      case "XmlDeclaration":
        return;
      case "CData":
        this.acceptCData(ev);
        return;
      case "Text":
        this.acceptText(ev);
        return;
      case "StartElement":
        this.acceptStartElement(ev);
        return;
      case "EndElement":
        this.acceptEndElement(ev);
        return;
      case "EntityReference":
        // Dropped, as the SAX conversion drops it.
        return;
    }
  }

  private acceptDoctype(ev: Extract<TreeEvent, { _tag: "Doctype" }>): void {
    if (this.mode !== "initial") return;
    // A lexer event (`Html.parseDocument`) has `null` identifiers, a SAX event `Option`s.
    const publicId = identifier(ev.publicId);
    const systemId = identifier(ev.systemId);
    this.documentMode = documentModeOf(ev.forceQuirks, ev.name, publicId, systemId);
    this.doctype = Option.some(
      Nodes.htmlDoctype(
        // The HTML parser lowercases the DOCTYPE name.
        ev.name.toLowerCase(),
        Option.getOrElse(publicId, () => ""),
        Option.getOrElse(systemId, () => ""),
      ),
    );
    this.mode = "beforeHtml";
  }

  private acceptComment(ev: Extract<TreeEvent, { _tag: "Comment" }>): void {
    if (this.mode === "afterAfterBody" || this.mode === "afterAfterFrameset") {
      // After </html>: a comment belongs at the document level.
      this.topLevel.push(Nodes.htmlComment(ev.data));
    } else if (
      (this.mode === "afterBody" || this.mode === "afterFrameset") &&
      Option.isSome(this.htmlEl)
    ) {
      // After </body>/frameset: a comment is the html element's last child.
      appendChild(this.htmlEl.value, Nodes.htmlComment(ev.data));
    } else {
      this.insert(Nodes.htmlComment(ev.data));
    }
  }

  private acceptProcessingInstruction(
    ev: Extract<TreeEvent, { _tag: "ProcessingInstruction" }>,
  ): void {
    // A bogus comment, as the HTML tokenizer makes of `<?target data?>`
    // (only an XML-mode event stream has processing instructions).
    this.insert(Nodes.htmlComment(`?${ev.target}${ev.data === "" ? "" : " " + ev.data}?`));
  }

  private acceptCData(ev: Extract<TreeEvent, { _tag: "CData" }>): void {
    const cur = this.adjustedCurrent;
    if (cur !== null && cur.ns !== HTML_NS) {
      // Foreign content: a real CDATA section is character data.
      if (Str.isNonEmpty(ev.data)) this.insertText(ev.data);
    } else {
      // HTML content: `<![CDATA[…]]>` is a bogus comment.
      this.insert(Nodes.htmlComment("[CDATA[" + ev.data + "]]"));
    }
  }

  private acceptText(ev: Extract<TreeEvent, { _tag: "Text" }>): void {
    const node = this.adjustedCurrent;
    if (node !== null && this.usesForeignRules(node, "char")) this.foreignText(ev.data);
    else this.onText(ev.data);
  }

  private acceptStartElement(ev: Extract<TreeEvent, { _tag: "StartElement" }>): void {
    const name = ev.name.toLowerCase();
    const attrs = ev.attributes.map((a) =>
      Nodes.htmlAttribute(a.name.toLowerCase(), a.value, null, null),
    );
    this.selfClosing = ev.selfClosing;
    const node = this.adjustedCurrent;
    if (node !== null && this.usesForeignRules(node, "start", name)) {
      this.foreignStart(node, name, attrs);
    } else {
      this.onStart(name, attrs);
    }
  }

  private acceptEndElement(ev: Extract<TreeEvent, { _tag: "EndElement" }>): void {
    const name = ev.name.toLowerCase();
    const node = this.adjustedCurrent;
    if (node !== null && this.usesForeignRules(node, "end", name)) this.foreignEnd(name);
    else this.onEnd(name);
  }

  // --- foreign content (SVG / MathML) -------------------------------------

  private isMathMLTextIP(el: MElement): boolean {
    return el.ns === MATHML_NS && isEl(MATHML_TEXT_IP, el);
  }

  private isHTMLIntegrationPoint(el: MElement): boolean {
    if (el.ns === MATHML_NS && el.name === "annotation-xml") {
      const enc = el.attrs.find((a) => a.name === "encoding")?.value.toLowerCase();
      return enc === "text/html" || enc === "application/xhtml+xml";
    }
    return (
      el.ns === SVG_NS && (el.name === "foreignObject" || el.name === "desc" || el.name === "title")
    );
  }

  /**
   * Whether the current node is in foreign content where HTML raw-text/rcdata
   * elements should NOT trigger their raw tokenizer state (i.e. a foreign
   * element that is not an integration point). Used by the coupled driver.
   */
  currentIsForeignContent(): boolean {
    const c = this.adjustedCurrent;
    return (
      c !== null && c.ns !== HTML_NS && !this.isHTMLIntegrationPoint(c) && !this.isMathMLTextIP(c)
    );
  }

  /**
   * Whether the current token should be processed with foreign-content rules
   * rather than the current insertion mode (per the WHATWG tree-construction
   * dispatcher).
   */
  private usesForeignRules(
    node: MElement, // the adjusted current node
    kind: "start" | "end" | "char",
    startName?: string,
  ): boolean {
    if (node.ns === HTML_NS) return false;
    if (this.isMathMLTextIP(node)) {
      if (kind === "char") return false;
      if (kind === "start" && startName !== "mglyph" && startName !== "malignmark") return false;
    }
    if (
      node.ns === MATHML_NS &&
      node.name === "annotation-xml" &&
      kind === "start" &&
      startName === "svg"
    ) {
      return false;
    }
    if (this.isHTMLIntegrationPoint(node)) {
      if (kind === "char" || kind === "start") return false;
    }
    return true;
  }

  /** Insert a foreign (SVG/MathML) element in the namespace of the current node. */
  private insertForeignElement(name: string, attrs: Array<HtmlAttribute>, ns: string): void {
    const tag = ns === SVG_NS ? svgTagName(name) : name;
    this.insertElement(tag, adjustForeignAttrs(attrs, ns), ns);
    if (this.selfClosing) this.popOpen();
  }

  private foreignText(data: string): void {
    if (/[^\t\n\f\r ]/.test(data)) this.framesetOk = false;
    // U+0000 in foreign content becomes U+FFFD.
    this.insertText(data.replaceAll("\u0000", "\uFFFD"));
  }

  private foreignStart(current: MElement, name: string, attrs: Array<HtmlAttribute>): void {
    const isFontBreakout =
      name === "font" &&
      attrs.some((a) => a.name === "color" || a.name === "face" || a.name === "size");
    if (isTag(FOREIGN_BREAKOUT, name) || isFontBreakout) {
      // Pop foreign elements until we're back at an HTML element or an
      // integration point, then reprocess the token with HTML rules.
      this.popOpenWhile(
        (el) => el.ns !== HTML_NS && !this.isMathMLTextIP(el) && !this.isHTMLIntegrationPoint(el),
      );
      this.onStart(name, attrs);
      return;
    }
    this.insertForeignElement(name, attrs, current.ns);
  }

  /** Whether an element is in the "special" category (namespace-aware). */
  private isSpecialElement(el: MElement): boolean {
    if (el.ns === HTML_NS) return isEl(SPECIAL, el);
    // Foreign elements are special only at the integration points.
    return this.isHTMLIntegrationPoint(el) || this.isMathMLTextIP(el);
  }

  private hasIntegrationPointAbove(idx: number): boolean {
    return Arr.some(
      this.open,
      (el, i) => i > idx && (this.isHTMLIntegrationPoint(el) || this.isMathMLTextIP(el)),
    );
  }

  private foreignEnd(name: string): void {
    // Walk up the stack of open elements (bottommost first) to the first node
    // that matches the end tag or sits directly on an HTML element; reaching the
    // topmost element ends the walk without a match.
    const stop = Arr.findLastIndex(
      this.open,
      (el, i) => i > 0 && (el.name.toLowerCase() === name || this.open[i - 1]?.ns === HTML_NS),
    );
    if (Option.isNone(stop)) return;
    const idx = stop.value;
    if (this.open[idx]?.name.toLowerCase() === name) {
      this.truncateOpen(idx);
      return;
    }
    // The next element up is HTML: process the end tag with HTML rules. An
    // HTML breakout tag (e.g. </p>) abandons the intervening foreign subtree
    // first, unless an integration point intervenes (then scope handles it).
    if (isTag(FOREIGN_BREAKOUT, name) && !this.hasIntegrationPointAbove(idx - 1)) {
      this.truncateOpen(idx);
    }
    this.onEnd(name);
  }

  // --- structural bootstrapping -------------------------------------------

  private ensureHtml(): void {
    if (Option.isNone(this.htmlEl)) {
      this.htmlEl = Option.some(this.insertElement("html", []));
      this.mode = "beforeHead";
    }
  }

  private ensureHead(attrs: Array<HtmlAttribute> = []): void {
    this.ensureHtml();
    if (Option.isNone(this.headEl)) {
      this.headEl = Option.some(this.insertElement("head", attrs));
      this.mode = "inHead";
    }
  }

  private ensureBody(): void {
    // (A fragment root standing in for the body is already in place.)
    if (Option.isSome(this.bodyEl)) return;
    this.ensureHtml();
    if (Option.isNone(this.headEl)) this.ensureHead();
    if (Option.isNone(this.bodyEl)) {
      // Pop head if still open.
      if (this.current?.name === "head") this.popOpen();
      this.bodyEl = Option.some(this.insertElement("body", []));
      this.mode = "inBody";
    }
  }

  /**
   * Character data. A single newline immediately after
   * <pre>/<listing>/<textarea> is dropped first (and nothing is left to do
   * when that empties it).
   */
  private onText(input: string): void {
    if (!this.ignoreLeadingNewline) {
      this.onCharacters(input);
      return;
    }
    this.ignoreLeadingNewline = false;
    const rest = input.startsWith("\n") ? input.slice(1) : input;
    if (Str.isNonEmpty(rest)) this.onCharacters(rest);
  }

  private onCharacters(data: string): void {
    // Text whose current node is a raw-text/rcdata element (script, style,
    // title, textarea, noframes, …) is that element's content regardless of mode.
    const open = this.current;
    if (open !== null && this.isRawTextName(open.name)) {
      this.insertText(data);
      return;
    }

    // Non-whitespace character data makes the document no longer frameset-ok.
    if (/[^\t\n\f\r ]/.test(data)) this.framesetOk = false;

    // Frameset modes keep only whitespace characters.
    if (
      this.mode === "inFrameset" ||
      this.mode === "afterFrameset" ||
      this.mode === "afterAfterFrameset"
    ) {
      const ws = data.replace(/[^\t\n\f\r ]/g, "");
      if (Str.isNonEmpty(ws)) this.insertText(ws);
      return;
    }

    // After </body>/</html>, non-whitespace content switches back to "in body".
    if (
      (this.mode === "afterBody" || this.mode === "afterAfterBody") &&
      /[^\t\n\f\r ]/.test(data)
    ) {
      this.mode = "inBody";
    }

    if (this.mode === "inHeadNoscript" && this.keptInNoscript(data)) return;
    this.throughSpine(data);
  }

  /**
   * In head noscript: whitespace stays (true); anything else pops noscript and
   * is reprocessed in "in head" (false).
   */
  private keptInNoscript(data: string): boolean {
    if (/[^\t\n\f\r ]/.test(data)) {
      this.popOpen(); // noscript
      this.mode = "inHead";
      return false;
    }
    this.insertText(data);
    return true;
  }

  /**
   * Text inside an open content element (e.g. <title>, <p>, <b>) belongs there
   * regardless of insertion mode. Only text directly in the structural spine
   * (document / <html> / <head>) drives the section transitions: its leading
   * whitespace is placed (or dropped) here and the rest opens the body. What
   * is left goes on as flow content.
   */
  private throughSpine(data: string): void {
    const cur = this.current;
    if (
      cur !== null &&
      ((cur.name !== "html" && cur.name !== "head") || this.isFragmentBody(cur))
    ) {
      this.onFlowText(data);
      return;
    }
    const inHead = cur !== null && cur.name === "head";
    if (/^[\t\n\f\r ]*$/.test(data)) {
      this.placeSpineWhitespace(data, inHead);
      return;
    }
    // Peel leading whitespace: kept in <head>/<html> around the head, dropped
    // before the head; the rest opens the body.
    const lead = /^[\t\n\f\r ]+/.exec(data);
    const keepLead = inHead || this.mode === "afterHead";
    if (lead && keepLead) this.insert(Nodes.htmlText(lead[0]));
    this.ensureBody();
    this.onFlowText(lead ? data.slice(lead[0].length) : data);
  }

  /** Whitespace-only text in the spine; leading inter-section whitespace is dropped. */
  private placeSpineWhitespace(data: string, inHead: boolean): void {
    if (inHead || this.mode === "afterHead") {
      // In <head>, or inter-section whitespace after </head> (kept in <html>).
      this.insert(Nodes.htmlText(data));
    } else if (
      Option.isSome(this.bodyEl) &&
      (this.mode === "afterBody" || this.mode === "afterAfterBody")
    ) {
      appendChild(this.bodyEl.value, Nodes.htmlText(data));
    }
  }

  /** Character data in flow content, by insertion mode. */
  private onFlowText(data: string): void {
    // In column group: whitespace stays; anything else closes the colgroup and
    // is reprocessed (or is ignored when there is no colgroup, e.g. in template).
    if (this.mode === "inColumnGroup") {
      const rest = data.replace(/^[\t\n\f\r ]+/, "");
      const ws = data.slice(0, data.length - rest.length);
      if (Str.isNonEmpty(ws)) this.insertText(ws);
      if (Str.isEmpty(rest)) return;
      if (this.current?.name === "colgroup") {
        this.popOpen();
        this.mode = "inTable";
        this.onText(rest);
      }
      return;
    }
    // Select content uses the in-body rules, so reconstruct formatting too.
    if (this.mode === "inSelect" || this.mode === "inSelectInTable") {
      this.reconstructFormatting();
      this.insertText(data);
      return;
    }
    // In table modes, only non-whitespace character data is foster-parented out
    // of the table; whitespace-only runs stay inside it, without reconstructing
    // or fostering. Foster parenting is enabled around the formatting
    // reconstruction too, so cloned formatting elements are relocated before
    // the table rather than left inside it.
    if (this.mode === "inTable" || this.mode === "inTableBody" || this.mode === "inRow") {
      if (/[^\t\n\f\r ]/.test(data)) {
        this.foster = true;
        this.reconstructFormatting();
        this.insertText(data);
        this.foster = false;
      } else {
        this.insertText(data);
      }
      return;
    }
    this.reconstructFormatting();
    this.insertText(data);
  }

  /** Insert character data, merging with the adjacent preceding text node (DOM coalescing). */
  private insertText(data: string): void {
    const target = this.current;
    if (this.appendsTo(target)) {
      Nodes.appendHtmlText(target.children, data);
      return;
    }
    const place = this.appropriatePlace();
    if (place.kind === "topLevel") {
      Nodes.appendHtmlText(this.topLevel, data);
      return;
    }
    const { parent } = place;
    if (place.kind === "append") {
      Nodes.appendHtmlText(parent.children, data);
      return;
    }
    const idx = parent.children.indexOf(place.before);
    const prev = idx > 0 ? parent.children[idx - 1] : undefined;
    if (prev !== undefined && prev._tag === "HtmlText") {
      parent.children[idx - 1] = Nodes.htmlText(prev.data + data);
    } else insertBefore(parent, Nodes.htmlText(data), place.before);
  }

  // --- start tags ----------------------------------------------------------

  private onStart(name: string, attrs: Array<HtmlAttribute>): void {
    // The "ignore next newline" flag only applies to the immediately following
    // character token; any tag clears it (it is re-armed below for pre/listing).
    this.ignoreLeadingNewline = false;
    if (name === "html") {
      this.ensureHtml();
      // With a template open the attributes are ignored; otherwise merge.
      if (Option.isSome(this.htmlEl) && !this.templateOpen) mergeAttrs(this.htmlEl.value, attrs);
      return;
    }
    if (name === "head") {
      this.ensureHead(attrs);
      return;
    }
    if (name === "body") {
      // Inside an open template a stray <body> start tag is ignored.
      if (this.templateOpen) return;
      this.ensureBody();
      if (Option.isSome(this.bodyEl)) mergeAttrs(this.bodyEl.value, attrs);
      // An explicit <body> tag makes the document no longer frameset-ok.
      this.framesetOk = false;
      return;
    }
    // <template> is not allowed in frameset modes (there it is ignored below).
    if (
      name === "template" &&
      this.mode !== "inFrameset" &&
      this.mode !== "afterFrameset" &&
      this.mode !== "afterAfterFrameset"
    ) {
      // Handled identically in every insertion mode (via the "in head" rules).
      if (Option.isNone(this.bodyEl)) this.ensureHead();
      // After </head>, the template still belongs in <head>.
      this.insertInHead("template", attrs, false);
      this.afe.push(MARKER);
      this.templateModes.push("inTemplate");
      this.mode = "inTemplate";
      return;
    }
    if (name === "frameset") {
      this.startFrameset(attrs);
      return;
    }
    if (name === "noscript") {
      // In head (scripting disabled), <noscript> opens "in head noscript".
      if (Option.isNone(this.bodyEl) && this.mode !== "afterHead") this.ensureHead();
      if (this.mode === "inHead") {
        // With scripting enabled it is a raw text element instead.
        this.insertElement("noscript", attrs);
        if (!this.scripting) this.mode = "inHeadNoscript";
        return;
      }
      // in body: a generic element
    } else if (
      isTag(HEAD_CONTENT, name) &&
      // In table modes only script/style/template use in-head rules; other
      // metadata tags are foster-parented out of the table (handled below).
      !(
        (this.mode === "inTable" || this.mode === "inTableBody" || this.mode === "inRow") &&
        name !== "script" &&
        name !== "style"
      )
    ) {
      // Head content. If we're still before/around the head, route it there.
      if (Option.isNone(this.bodyEl)) {
        this.ensureHead();
      }
      // After </head>, a stray head element is processed in <head> (which is
      // pushed back on, then removed); void ones are popped immediately. For
      // title/style/script/noframes the tokenizer already delivered text + end
      // tag (raw/rcdata), so nothing special to do here.
      const isVoidHead =
        isTag(VOID, name) ||
        name === "meta" ||
        name === "link" ||
        name === "base" ||
        name === "basefont" ||
        name === "bgsound";
      this.insertInHead(name, attrs, isVoidHead);
      return;
    }

    // Frameset / in-head-noscript modes never synthesize a body before dispatch.
    if (
      this.mode === "inFrameset" ||
      this.mode === "afterFrameset" ||
      this.mode === "afterAfterFrameset" ||
      this.mode === "inHeadNoscript"
    ) {
      this.dispatchStart(name, attrs);
      return;
    }
    // Everything else implies we have a body, then dispatch by insertion mode.
    // Inside an open <template>, content lands in the template's contents — never
    // synthesize the document <body>.
    if (this.templateOpen) this.ensureHtml();
    else this.ensureBody();
    this.dispatchStart(name, attrs);
  }

  /**
   * Insert a head element. After </head> the head element is pushed back on the
   * stack around the insertion and removed again; `popAfter` pops the inserted
   * (void) element immediately.
   */
  private insertInHead(name: string, attrs: Array<HtmlAttribute>, popAfter: boolean): void {
    const head = Option.getOrNull(this.headEl);
    const reopenHead = this.mode === "afterHead" && head !== null && !this.open.includes(head);
    if (reopenHead) this.pushStack(head);
    this.insertElement(name, attrs);
    if (popAfter) this.popOpen();
    if (reopenHead) {
      const hi = this.open.indexOf(head);
      if (hi !== -1) this.removeOpen(hi);
    }
  }

  /** Start-tag handlers per insertion mode. */
  private readonly startHandlers: ModeTable<(name: string, attrs: Array<HtmlAttribute>) => void> = {
    initial: (name, attrs) => this.inBodyStart(name, attrs),
    beforeHtml: (name, attrs) => this.inBodyStart(name, attrs),
    beforeHead: (name, attrs) => this.inBodyStart(name, attrs),
    inHead: (name, attrs) => this.inBodyStart(name, attrs),
    inHeadNoscript: (name, attrs) => this.inHeadNoscriptStart(name, attrs),
    afterHead: (name, attrs) => this.inBodyStart(name, attrs),
    inBody: (name, attrs) => this.inBodyStart(name, attrs),
    inTable: (name, attrs) => this.inTableStart(name, attrs),
    inTableBody: (name, attrs) => this.inTableBodyStart(name, attrs),
    inRow: (name, attrs) => this.inRowStart(name, attrs),
    inCell: (name, attrs) => this.inCellStart(name, attrs),
    inCaption: (name, attrs) => this.inCaptionStart(name, attrs),
    inColumnGroup: (name, attrs) => this.inColumnGroupStart(name, attrs),
    inSelect: (name, attrs) => this.inSelectStart(name, attrs),
    inSelectInTable: (name, attrs) => this.inSelectInTableStart(name, attrs),
    inTemplate: (name, attrs) => this.inTemplateStart(name, attrs),
    inFrameset: (name, attrs) => this.inFramesetStart(name, attrs),
    // html and noframes are handled earlier in onStart; everything else is ignored.
    afterFrameset: () => undefined,
    afterAfterFrameset: () => undefined,
    afterBody: (name, attrs) => this.inBodyStart(name, attrs),
    afterAfterBody: (name, attrs) => this.inBodyStart(name, attrs),
  };

  private dispatchStart(name: string, attrs: Array<HtmlAttribute>): void {
    this.startHandlers[this.mode](name, attrs);
  }

  private switchTemplateMode(m: Mode): void {
    this.templateModes.pop();
    this.templateModes.push(m);
    this.mode = m;
  }

  private inTemplateStart(name: string, attrs: Array<HtmlAttribute>): void {
    // Head-content tags (base/link/meta/script/style/title/...) are handled
    // earlier in onStart before dispatch, so they never reach here.
    this.switchTemplateMode(templateModeForStart(name));
    this.dispatchStart(name, attrs);
  }

  private inHeadNoscriptStart(name: string, attrs: Array<HtmlAttribute>): void {
    // `onStart` handles `html`, `head` and the head-content tags (basefont,
    // bgsound, link, meta, noframes, style) by the "in head" rules before it
    // dispatches, so they never reach here.
    if (name === "noscript") return; // ignore
    // Pop the noscript element and reprocess the token in "in head".
    this.popOpen();
    this.mode = "inHead";
    this.onStart(name, attrs);
  }

  // --- frameset ------------------------------------------------------------

  private startFrameset(attrs: Array<HtmlAttribute>): void {
    // Before/after head with no body yet: this is a frameset document.
    if (
      Option.isNone(this.bodyEl) &&
      (this.mode === "initial" ||
        this.mode === "beforeHtml" ||
        this.mode === "beforeHead" ||
        this.mode === "inHead" ||
        this.mode === "afterHead")
    ) {
      this.ensureHead();
      if (this.current?.name === "head") this.popOpen();
      this.insertElement("frameset", attrs);
      this.mode = "inFrameset";
      return;
    }
    // In body: only a frameset-ok document with a real <body> as the second
    // open element may be replaced; otherwise ignore the token.
    if (this.mode === "inFrameset") {
      this.insertElement("frameset", attrs);
      return;
    }
    const body = this.open[1];
    if (this.framesetOk && body !== undefined && body.name === "body") {
      detach(body);
      this.truncateOpen(1);
      this.bodyEl = Option.none();
      this.insertElement("frameset", attrs);
      this.mode = "inFrameset";
    }
    // else: ignore the token.
  }

  private inFramesetStart(name: string, attrs: Array<HtmlAttribute>): void {
    // noframes is routed through the in-head handling earlier in onStart; other
    // tags are ignored.
    if (name === "frameset") {
      this.insertElement("frameset", attrs);
    } else if (name === "frame") {
      this.insertElement("frame", attrs);
      this.popOpen();
    }
  }

  private inTableContext(): boolean {
    return Arr.some(
      this.open,
      (el) =>
        el.name === "table" ||
        el.name === "tbody" ||
        el.name === "tfoot" ||
        el.name === "thead" ||
        el.name === "tr" ||
        el.name === "td" ||
        el.name === "th" ||
        el.name === "caption",
    );
  }

  private hasSelectInScope(): boolean {
    return this.hasInScope("select", DEFAULT_SCOPE);
  }

  /** An `<optgroup>` start tag: closes an open option / optgroup first. */
  private insertOptgroup(attrs: Array<HtmlAttribute>): void {
    if (this.current?.name === "option") this.popOpen();
    if (this.current?.name === "optgroup") this.popOpen();
    this.reconstructFormatting();
    this.insertElement("optgroup", attrs);
  }

  /**
   * A nested <select> acts as </select>; an <input> / <textarea> closes the
   * select and is reprocessed. Ignored when no select is in scope.
   */
  private leaveSelectFor(name: string, attrs: Array<HtmlAttribute>): void {
    if (!this.hasSelectInScope()) return;
    this.popUntilIncluding("select");
    this.resetInsertionMode();
    if (name !== "select") this.dispatchStart(name, attrs);
  }

  private inSelectStart(name: string, attrs: Array<HtmlAttribute>): void {
    if (name === "option") {
      if (this.current?.name === "option") this.popOpen();
      this.reconstructFormatting();
      this.insertElement("option", attrs);
      return;
    }
    if (name === "optgroup") {
      this.insertOptgroup(attrs);
      return;
    }
    if (name === "hr") {
      if (this.current?.name === "option") this.popOpen();
      if (this.current?.name === "optgroup") this.popOpen();
      this.insertElement("hr", attrs);
      this.popOpen();
      return;
    }
    if (name === "select" || name === "input" || name === "textarea") {
      this.leaveSelectFor(name, attrs);
      return;
    }
    // Other content is parsed with the in-body rules (it nests in the select).
    this.inBodyStart(name, attrs);
  }

  private inSelectInTableStart(name: string, attrs: Array<HtmlAttribute>): void {
    if (isTag(SELECT_TABLE_TAGS, name)) {
      this.popUntilIncluding("select");
      this.resetInsertionMode();
      this.dispatchStart(name, attrs);
      return;
    }
    return this.inSelectStart(name, attrs);
  }

  /** Process a start tag with the in-body rules but foster-parented (the "anything else in table" case). */
  private fosterInBody(name: string, attrs: Array<HtmlAttribute>): void {
    this.foster = true;
    this.inBodyStart(name, attrs);
    this.foster = false;
  }

  /** The table-structure start tags in "in table" (caption, colgroup, col, row groups, rows, cells); false for anything else. */
  private tableStructureStart(name: string, attrs: Array<HtmlAttribute>): boolean {
    if (name === "caption") {
      this.clearStackBackTo(TABLE_CONTEXT);
      this.afe.push(MARKER);
      this.insertElement("caption", attrs);
      this.mode = "inCaption";
      return true;
    }
    if (name === "colgroup") {
      this.clearStackBackTo(TABLE_CONTEXT);
      this.insertElement("colgroup", attrs);
      this.mode = "inColumnGroup";
      return true;
    }
    if (name === "col") {
      this.clearStackBackTo(TABLE_CONTEXT);
      this.insertElement("colgroup", []);
      this.mode = "inColumnGroup";
      this.inColumnGroupStart("col", attrs);
      return true;
    }
    if (name === "tbody" || name === "tfoot" || name === "thead") {
      this.clearStackBackTo(TABLE_CONTEXT);
      this.insertElement(name, attrs);
      this.mode = "inTableBody";
      return true;
    }
    if (name === "td" || name === "th" || name === "tr") {
      this.clearStackBackTo(TABLE_CONTEXT);
      this.insertElement("tbody", []);
      this.mode = "inTableBody";
      this.inTableBodyStart(name, attrs);
      return true;
    }
    return false;
  }

  private inTableStart(name: string, attrs: Array<HtmlAttribute>): void {
    if (this.tableStructureStart(name, attrs)) return;
    if (name === "table") {
      // Nested <table>: act as if </table> then reprocess.
      if (this.hasInScope("table", TABLE_SCOPE)) {
        this.popUntilIncluding("table");
        this.resetInsertionMode();
        this.dispatchStart("table", attrs);
      }
      return;
    }
    if (name === "style" || name === "script") {
      this.insertElement(name, attrs);
      return;
    }
    if (name === "form") {
      // In table: insert the form, set the pointer, and pop it immediately.
      if (Option.isSome(this.formEl) || this.templateOpen) return;
      this.formEl = Option.some(this.insertElement("form", attrs));
      this.popOpen();
      return;
    }
    // <input type=hidden> is inserted into the table; others foster out.
    if (
      name === "input" &&
      attrs.some((a) => a.name === "type" && a.value.toLowerCase() === "hidden")
    ) {
      this.insertElement("input", attrs);
      this.popOpen();
      return;
    }
    this.fosterInBody(name, attrs);
  }

  private inTableBodyStart(name: string, attrs: Array<HtmlAttribute>): void {
    if (name === "tr") {
      this.clearStackBackTo(TABLE_BODY_CONTEXT);
      this.insertElement("tr", attrs);
      this.mode = "inRow";
      return;
    }
    if (name === "td" || name === "th") {
      this.clearStackBackTo(TABLE_BODY_CONTEXT);
      this.insertElement("tr", []);
      this.mode = "inRow";
      this.inRowStart(name, attrs);
      return;
    }
    if (
      name === "caption" ||
      name === "col" ||
      name === "colgroup" ||
      name === "tbody" ||
      name === "tfoot" ||
      name === "thead"
    ) {
      if (this.hasAnyTableSection()) {
        this.clearStackBackTo(TABLE_BODY_CONTEXT);
        this.popOpen();
        this.mode = "inTable";
        this.dispatchStart(name, attrs);
      }
      return;
    }
    this.inTableStart(name, attrs);
  }

  private inRowStart(name: string, attrs: Array<HtmlAttribute>): void {
    if (name === "td" || name === "th") {
      this.clearStackBackTo(TABLE_ROW_CONTEXT);
      this.insertElement(name, attrs);
      this.mode = "inCell";
      this.afe.push(MARKER);
      return;
    }
    if (
      name === "caption" ||
      name === "col" ||
      name === "colgroup" ||
      name === "tbody" ||
      name === "tfoot" ||
      name === "thead" ||
      name === "tr"
    ) {
      if (this.hasInScope("tr", TABLE_SCOPE)) {
        this.clearStackBackTo(TABLE_ROW_CONTEXT);
        this.popOpen();
        this.mode = "inTableBody";
        this.dispatchStart(name, attrs);
      }
      return;
    }
    this.inTableStart(name, attrs);
  }

  private inCellStart(name: string, attrs: Array<HtmlAttribute>): void {
    if (isTag(STRAY_TABLE_TAGS, name)) {
      if (this.hasInScope("td", TABLE_SCOPE) || this.hasInScope("th", TABLE_SCOPE)) {
        this.closeCell();
        this.dispatchStart(name, attrs);
      }
      return;
    }
    return this.inBodyStart(name, attrs);
  }

  private inCaptionStart(name: string, attrs: Array<HtmlAttribute>): void {
    if (isTag(STRAY_TABLE_TAGS, name) || name === "table") {
      if (this.hasInScope("caption", TABLE_SCOPE)) {
        this.generateImpliedEndTags();
        this.popUntilIncluding("caption");
        this.clearFormattingToMarker();
        this.mode = "inTable";
        this.dispatchStart(name, attrs);
      }
      return;
    }
    return this.inBodyStart(name, attrs);
  }

  private inColumnGroupStart(name: string, attrs: Array<HtmlAttribute>): void {
    if (name === "col") {
      this.insertElement("col", attrs);
      this.popOpen();
      return;
    }
    if (this.current?.name === "colgroup") {
      this.popOpen();
      this.mode = "inTable";
      this.dispatchStart(name, attrs);
    }
  }

  private hasAnyTableSection(): boolean {
    return (
      this.hasInScope("tbody", TABLE_SCOPE) ||
      this.hasInScope("tfoot", TABLE_SCOPE) ||
      this.hasInScope("thead", TABLE_SCOPE)
    );
  }

  private closeCell(): void {
    const cell = this.hasInScope("td", TABLE_SCOPE) ? "td" : "th";
    this.generateImpliedEndTags();
    this.popUntilIncluding(cell);
    this.clearFormattingToMarker();
    this.mode = "inRow";
  }

  private clearFormattingToMarker(): void {
    popThrough(this.afe, isMarker);
  }

  private inBodyStart(name: string, attrs: Array<HtmlAttribute>): void {
    // <image> is a willful violation: it is treated as <img>.
    if (name === "image") name = "img";

    // Certain start tags make the document no longer frameset-ok, so a later
    // <frameset> can no longer replace the body.
    if (
      isTag(FRAMESET_NOT_OK, name) ||
      (name === "input" &&
        !attrs.some((a) => a.name === "type" && a.value.toLowerCase() === "hidden"))
    ) {
      this.framesetOk = false;
    }

    // Stray table-section start tags are ignored in the body.
    if (isTag(STRAY_TABLE_TAGS, name)) return;

    if (isTag(CLOSES_P, name) && this.hasInScope("p", BUTTON_SCOPE)) {
      // In quirks mode <table> does not close an open <p>.
      if (name !== "table" || this.documentMode !== "quirks") this.closeP();
    }

    // <pre>/<listing>/<textarea> swallow an immediately-following newline.
    if (name === "pre" || name === "listing" || name === "textarea") {
      this.ignoreLeadingNewline = true;
    }

    if (name === "form") {
      // Only one open form outside templates (the form element pointer).
      if (Option.isSome(this.formEl) && !this.templateOpen) return;
      if (this.hasInScope("p", BUTTON_SCOPE)) this.closeP();
      const el = this.insertElement("form", attrs);
      if (!this.templateOpen) this.formEl = Option.some(el);
      return;
    }

    if (name === "applet" || name === "marquee" || name === "object") {
      this.reconstructFormatting();
      this.insertElement(name, attrs);
      this.afe.push(MARKER);
      this.framesetOk = false;
      return;
    }

    if (name === "button") {
      // A <button> in scope is closed first.
      if (this.hasInScope("button", DEFAULT_SCOPE)) {
        this.generateImpliedEndTags();
        this.popUntilIncluding("button");
      }
      this.reconstructFormatting();
      this.insertElement("button", attrs);
      return;
    }

    if (name === "table") {
      this.insertElement("table", attrs);
      this.mode = "inTable";
      return;
    }

    if (name === "select") {
      this.reconstructFormatting();
      this.insertElement("select", attrs);
      this.mode = this.inTableContext() ? "inSelectInTable" : "inSelect";
      return;
    }

    if (name === "svg" || name === "math") {
      this.reconstructFormatting();
      const ns = name === "svg" ? SVG_NS : MATHML_NS;
      this.insertElement(name, adjustForeignAttrs(attrs, ns), ns);
      if (this.selfClosing) this.popOpen();
      return;
    }

    if (name === "optgroup") {
      this.insertOptgroup(attrs);
      return;
    }

    if (name === "option") {
      if (this.current?.name === "option") this.popOpen();
      this.reconstructFormatting();
      this.insertElement("option", attrs);
      return;
    }

    if (name === "li") {
      this.closeListItem("li", LIST_ITEM_SCOPE);
    } else if (name === "dd" || name === "dt") {
      this.closeListItem(name, DEFAULT_SCOPE, ["dd", "dt"]);
    }

    if (isTag(HEADINGS, name) && this.current && isEl(HEADINGS, this.current)) {
      this.popOpen();
    }

    if (name === "a") {
      // If an <a> is already in the active formatting list, run AAA on it first.
      const existing = this.lastFormatting("a");
      if (Option.isSome(existing)) {
        this.adoptionAgency("a");
        this.removeFromAfe(existing.value);
        const oi = this.open.indexOf(existing.value);
        if (oi !== -1) this.removeOpen(oi);
      }
    }

    if (name === "nobr" && this.hasInScope("nobr", DEFAULT_SCOPE)) {
      this.adoptionAgency("nobr");
    }

    // Ruby annotation tags close open ruby sub-parts (generate implied end tags).
    if (name === "rb" || name === "rtc") {
      this.generateImpliedEndTags();
      this.insertElement(name, attrs);
      return;
    }
    if (name === "rp" || name === "rt") {
      this.generateImpliedEndTags("rtc");
      this.insertElement(name, attrs);
      return;
    }

    // Block elements are inserted without reconstructing active formatting.
    if (isTag(BLOCK_INSERT, name)) {
      this.insertElement(name, attrs);
      return;
    }

    if (isTag(FORMATTING, name)) {
      this.reconstructFormatting();
      const el = this.insertElement(name, attrs);
      this.pushFormatting(el);
      return;
    }

    // void elements
    if (isTag(VOID, name)) {
      this.reconstructFormatting();
      const el = this.insertElement(name, attrs);
      this.popOpen();
      void el;
      return;
    }

    // Generic flow content.
    this.reconstructFormatting();
    this.insertElement(name, attrs);
  }

  private closeP(): void {
    this.generateImpliedEndTags("p");
    this.popUntilIncluding("p");
  }

  private closeListItem(name: string, scope: number, names: ReadonlyArray<string> = [name]): void {
    // The topmost list item of the given kind, unless a special element (other
    // than address/div/p) comes first.
    const found = Arr.findLast(
      this.open,
      (el) =>
        names.includes(el.name) ||
        (isEl(scope, el) && el.name !== "p" && el.name !== "address" && el.name !== "div"),
    );
    if (Option.isSome(found) && names.includes(found.value.name)) {
      this.generateImpliedEndTags(found.value.name);
      this.popUntilIncluding(found.value.name);
    }
  }

  // --- end tags ------------------------------------------------------------

  private onEnd(name: string): void {
    this.ignoreLeadingNewline = false;
    // A matching raw-text/rcdata element (e.g. </noframes>) is always popped,
    // even in frameset modes where other end tags are ignored.
    if (this.isRawTextName(name) && this.current?.name === name) {
      this.popOpen();
      return;
    }
    if (name === "template") {
      // Processed via the "in head" rules; targets the HTML <template> (a foreign
      // <svg template> is a different element).
      if (!Arr.some(this.open, isHtmlTemplate)) return;
      this.generateImpliedEndTagsThoroughly();
      this.popOpenThrough(isHtmlTemplate);
      this.clearFormattingToMarker();
      this.templateModes.pop();
      this.resetInsertionMode();
      return;
    }
    if (this.mode === "inHeadNoscript") {
      // </noscript> returns to "in head"; </br> reprocesses; others are ignored.
      if (name === "noscript") {
        this.popOpen();
        this.mode = "inHead";
        return;
      }
      if (name === "br") {
        this.popOpen();
        this.mode = "inHead";
        // fall through to the </br> handling below
      } else {
        return;
      }
    }
    // In table-structural modes, </html> and </body> are ignored (the table
    // insertion modes handle their own end tags below).
    const tableMode =
      this.mode === "inTable" ||
      this.mode === "inTableBody" ||
      this.mode === "inRow" ||
      this.mode === "inCell" ||
      this.mode === "inCaption" ||
      this.mode === "inColumnGroup";
    if (name === "html") {
      if (tableMode) {
        // fall through to the table mode dispatch (ignored there)
      } else if (this.mode === "afterFrameset" || this.mode === "afterAfterFrameset") {
        this.mode = "afterAfterFrameset";
        return;
      } else {
        // </html> cascades through head/body creation to "after after body".
        this.ensureBody();
        this.mode = "afterAfterBody";
        return;
      }
    }
    if (name === "frameset" && this.mode === "inFrameset") {
      if (this.current?.name === "html") return; // fragment edge: ignore
      this.popOpen();
      if (this.current?.name !== "frameset") this.mode = "afterFrameset";
      return;
    }
    if (name === "body" && !tableMode) {
      if (this.mode === "inFrameset" || this.mode === "afterFrameset") return;
      this.ensureBody();
      this.mode = "afterBody";
      return;
    }
    // In frameset modes all other end tags are ignored.
    if (
      this.mode === "inFrameset" ||
      this.mode === "afterFrameset" ||
      this.mode === "afterAfterFrameset"
    ) {
      return;
    }

    // A </br> end tag is treated as a <br> start tag.
    if (name === "br") {
      this.onStart("br", []);
      return;
    }
    if (name === "head") {
      if (Option.isSome(this.bodyEl)) return; // ignored once in the body
      // Cascade: ensure a head, pop it, and move to "after head".
      this.ensureHead();
      if (this.current?.name === "head") this.popOpen();
      this.mode = "afterHead";
      return;
    }

    // Table insertion modes handle their own end tags.
    if (this.endHandlers[this.mode](name)) return;

    // Before a body exists these end tags don't open one — they're ignored.
    const noBodyYet = Option.isNone(this.bodyEl) && !this.templateOpen;

    if (name === "p") {
      if (noBodyYet) return;
      if (!this.hasInScope("p", BUTTON_SCOPE)) {
        // Act as if <p></p> — insert an empty paragraph (foster-parented out of
        // a table when in a table insertion mode).
        const inTableMode =
          this.mode === "inTable" || this.mode === "inTableBody" || this.mode === "inRow";
        if (inTableMode) this.foster = true;
        this.insertElement("p", []);
        this.foster = false;
      }
      this.closeP();
      return;
    }

    if (isTag(FORMATTING, name)) {
      if (noBodyYet) return;
      this.adoptionAgency(name);
      return;
    }

    if (name === "form" && !this.templateOpen) {
      const node = this.formEl;
      this.formEl = Option.none();
      const i = Option.isSome(node) ? this.open.indexOf(node.value) : -1;
      if (i === -1) return;
      this.generateImpliedEndTags();
      this.removeOpen(i);
      return;
    }

    if (name === "applet" || name === "marquee" || name === "object") {
      if (this.hasInScope(name, DEFAULT_SCOPE)) {
        this.generateImpliedEndTags();
        this.popUntilIncluding(name);
        this.clearFormattingToMarker();
      }
      return;
    }

    // Block elements: close to and including the named element if it's in scope.
    if (isTag(BLOCK_END, name)) {
      if (this.hasInScope(name, DEFAULT_SCOPE)) {
        this.generateImpliedEndTags();
        this.popUntilIncluding(name);
      }
      return;
    }

    if (name === "li") {
      if (this.hasInScope("li", LIST_ITEM_SCOPE)) {
        this.generateImpliedEndTags("li");
        this.popUntilIncluding("li");
      }
      return;
    }

    if (name === "dd" || name === "dt") {
      if (this.hasInScope(name, DEFAULT_SCOPE)) {
        this.generateImpliedEndTags(name);
        this.popUntilIncluding(name);
      }
      return;
    }

    if (isTag(HEADINGS, name)) {
      // Close the nearest heading of any level if one is in scope.
      if (this.inScope(HEADINGS, DEFAULT_SCOPE)) {
        this.generateImpliedEndTags();
        this.popOpenThrough(isHeading);
      }
      return;
    }

    // Any other end tag — close the matching open element wherever it is (this
    // also pops head-level rcdata elements like </title> without forcing a body).
    this.anyOtherEndTag(name);
  }

  private anyOtherEndTag(name: string): void {
    // The topmost element with this name, unless a special element comes first
    // (then the end tag is ignored).
    const open = this.open;
    let stop = open.length - 1;
    let el = open[stop];
    while (el !== undefined && el.name !== name && !this.isSpecialElement(el)) el = open[--stop];
    if (el === undefined || el.name !== name) return;
    this.generateImpliedEndTags(name);
    // pop up to and including the element
    this.truncateOpen(stop);
  }

  // --- table-mode end tags (return true if handled) -----------------------

  /** End-tag handlers per insertion mode; `false` falls through to the in-body rules. */
  private readonly endHandlers: ModeTable<(name: string) => boolean> = {
    initial: () => false,
    beforeHtml: () => false,
    beforeHead: () => false,
    inHead: () => false,
    inHeadNoscript: () => false,
    afterHead: () => false,
    inBody: () => false,
    inTable: (name) => this.inTableEnd(name),
    inTableBody: (name) => this.inTableBodyEnd(name),
    inRow: (name) => this.inRowEnd(name),
    inCell: (name) => this.inCellEnd(name),
    inCaption: (name) => this.inCaptionEnd(name),
    inColumnGroup: (name) => this.inColumnGroupEnd(name),
    inSelect: (name) => this.inSelectEnd(name),
    inSelectInTable: (name) => this.inSelectInTableEnd(name),
    // Only </template> (handled in onEnd) is meaningful; ignore other end tags.
    inTemplate: () => true,
    inFrameset: () => false,
    afterFrameset: () => false,
    afterAfterFrameset: () => false,
    afterBody: () => false,
    afterAfterBody: () => false,
  };

  private inTableEnd(name: string): boolean {
    if (name === "table") {
      if (this.hasInScope("table", TABLE_SCOPE)) {
        this.popUntilIncluding("table");
        this.resetInsertionMode();
      }
      return true;
    }
    // body/caption/col/colgroup/html/tbody/td/tfoot/th/thead/tr: ignored here.
    return (
      name === "body" ||
      name === "caption" ||
      name === "col" ||
      name === "colgroup" ||
      name === "html" ||
      isTag(STRAY_TABLE_TAGS, name)
    );
  }

  private inTableBodyEnd(name: string): boolean {
    if (name === "tbody" || name === "tfoot" || name === "thead") {
      if (this.hasInScope(name, TABLE_SCOPE)) {
        this.clearStackBackTo(TABLE_BODY_CONTEXT);
        this.popOpen();
        this.mode = "inTable";
      }
      return true;
    }
    if (name === "table") {
      if (this.hasAnyTableSection()) {
        this.clearStackBackTo(TABLE_BODY_CONTEXT);
        this.popOpen();
        this.mode = "inTable";
        this.onEnd("table");
      }
      return true;
    }
    if (
      name === "body" ||
      name === "caption" ||
      name === "col" ||
      name === "colgroup" ||
      name === "html" ||
      name === "td" ||
      name === "th" ||
      name === "tr"
    ) {
      return true;
    }
    return this.inTableEnd(name);
  }

  private inRowEnd(name: string): boolean {
    if (name === "tr") {
      if (this.hasInScope("tr", TABLE_SCOPE)) {
        this.clearStackBackTo(TABLE_ROW_CONTEXT);
        this.popOpen();
        this.mode = "inTableBody";
      }
      return true;
    }
    if (name === "table") {
      if (this.hasInScope("tr", TABLE_SCOPE)) {
        this.clearStackBackTo(TABLE_ROW_CONTEXT);
        this.popOpen();
        this.mode = "inTableBody";
        this.onEnd("table");
      }
      return true;
    }
    if (name === "tbody" || name === "tfoot" || name === "thead") {
      if (this.hasInScope(name, TABLE_SCOPE)) {
        if (this.hasInScope("tr", TABLE_SCOPE)) {
          this.clearStackBackTo(TABLE_ROW_CONTEXT);
          this.popOpen();
          this.mode = "inTableBody";
        }
        this.onEnd(name);
      }
      return true;
    }
    if (
      name === "body" ||
      name === "caption" ||
      name === "col" ||
      name === "colgroup" ||
      name === "html" ||
      name === "td" ||
      name === "th"
    ) {
      return true;
    }
    return this.inTableEnd(name);
  }

  private inCellEnd(name: string): boolean {
    if (name === "td" || name === "th") {
      if (this.hasInScope(name, TABLE_SCOPE)) {
        this.generateImpliedEndTags();
        this.popUntilIncluding(name);
        this.clearFormattingToMarker();
        this.mode = "inRow";
      }
      return true;
    }
    if (
      name === "table" ||
      name === "tbody" ||
      name === "tfoot" ||
      name === "thead" ||
      name === "tr"
    ) {
      if (this.hasInScope(name, TABLE_SCOPE)) {
        this.closeCell();
        this.onEnd(name);
      }
      return true;
    }
    if (
      name === "body" ||
      name === "caption" ||
      name === "col" ||
      name === "colgroup" ||
      name === "html"
    ) {
      return true;
    }
    return false; // anything else uses the in-body rules
  }

  private inCaptionEnd(name: string): boolean {
    if (name === "caption" || name === "table") {
      if (this.hasInScope("caption", TABLE_SCOPE)) {
        this.generateImpliedEndTags();
        this.popUntilIncluding("caption");
        this.clearFormattingToMarker();
        this.mode = "inTable";
        if (name === "table") this.onEnd("table");
      }
      return true;
    }
    if (
      name === "body" ||
      name === "col" ||
      name === "colgroup" ||
      name === "html" ||
      isTag(STRAY_TABLE_TAGS, name)
    ) {
      return true;
    }
    return false; // anything else uses the in-body rules
  }

  private inSelectEnd(name: string): boolean {
    if (name === "optgroup") {
      if (this.current?.name === "option" && this.open.at(-2)?.name === "optgroup") {
        this.popOpen();
      }
      if (this.current?.name === "optgroup") this.popOpen();
      return true;
    }
    if (name === "option") {
      if (this.current?.name === "option") this.popOpen();
      return true;
    }
    if (name === "select") {
      if (this.hasSelectInScope()) {
        this.popUntilIncluding("select");
        this.resetInsertionMode();
      }
      return true;
    }
    return false; // other end tags use the in-body rules
  }

  private inSelectInTableEnd(name: string): boolean {
    if (isTag(SELECT_TABLE_TAGS, name)) {
      if (this.hasInScope(name, TABLE_SCOPE)) {
        this.popUntilIncluding("select");
        this.resetInsertionMode();
        this.onEnd(name);
      }
      return true;
    }
    return this.inSelectEnd(name);
  }

  private inColumnGroupEnd(name: string): boolean {
    if (name === "colgroup") {
      if (this.current?.name === "colgroup") {
        this.popOpen();
        this.mode = "inTable";
      }
      return true;
    }
    if (name === "col") return true;
    if (this.current?.name === "colgroup") {
      this.popOpen();
      this.mode = "inTable";
      this.onEnd(name);
      return true;
    }
    return true;
  }

  // --- active formatting helpers ------------------------------------------

  /** The last active formatting element with this name after the last marker. */
  private lastFormatting(name: string): Option.Option<MElement> {
    return Option.filter(
      Arr.findLast(this.afe, (e) => isMarker(e) || e.name === name),
      isFormattingElement,
    );
  }

  private removeFromAfe(el: MElement): void {
    const i = this.afe.indexOf(el);
    if (i !== -1) this.afe.splice(i, 1);
  }

  // --- the adoption agency algorithm --------------------------------------

  /** Insert a node into a target, foster-parenting if the target is a table section. */
  private fosterOrAppend(target: MElement, node: MNode): void {
    const anchor = isFosterTarget(target) ? this.fosterAnchor() : Option.none<StackEntry>();
    if (Option.isNone(anchor)) {
      appendChild(target, node);
      return;
    }
    const { el, index } = anchor.value;
    if (isHtmlTemplate(el)) {
      appendChild(el, node);
    } else if (el.parent !== null) {
      insertBefore(el.parent, node, el);
    } else {
      const prev = this.open[index - 1];
      if (prev) appendChild(prev, node);
    }
  }

  private adoptionAgency(subject: string): void {
    // Step 1
    const cur = this.current;
    if (cur && cur.name === subject && !this.afe.includes(cur)) {
      this.popOpen();
      return;
    }

    let outer = 0;
    while (outer < 8) {
      outer++;

      // Step 4.3: formatting element
      const formatting = this.lastFormatting(subject);
      if (Option.isNone(formatting)) {
        this.anyOtherEndTag(subject);
        return;
      }
      const formattingElement = formatting.value;
      // Step 4.4
      const feOpenIdx = this.open.indexOf(formattingElement);
      if (feOpenIdx === -1) {
        this.removeFromAfe(formattingElement);
        return;
      }
      // Step 4.5 (a <select> ancestor also bounds the scope, so a formatting
      // element outside an open select is not adopted across it).
      if (!this.hasInScope(formattingElement.name, AAA_SCOPE)) {
        return;
      }
      // Step 4.7: furthest block
      const furthest = Arr.findFirst(
        this.open,
        (el, i) => i > feOpenIdx && this.isSpecialElement(el),
      );
      // Step 4.8
      if (Option.isNone(furthest)) {
        this.truncateOpen(feOpenIdx);
        this.removeFromAfe(formattingElement);
        return;
      }
      const furthestBlock = furthest.value;
      // Step 4.9 (the formatting element is never the root <html>, so it always
      // has an element below it on the stack)
      const commonAncestor = this.open[feOpenIdx - 1];
      if (commonAncestor === undefined) return;
      // Step 4.10: bookmark
      let bookmark = this.afe.indexOf(formattingElement);
      // Step 4.11
      let node = furthestBlock;
      let lastNode = furthestBlock;
      let nodeIdx = this.open.indexOf(node);
      let inner = 0;
      while (true) {
        inner++;
        nodeIdx--;
        // The formatting element is below the furthest block, so it is reached
        // before the walk runs off the stack.
        const next = this.open[nodeIdx];
        if (next === undefined || next === formattingElement) break;
        node = next;
        const afeIdx = this.afe.indexOf(node);
        if (inner > 3 && afeIdx !== -1) {
          this.afe.splice(afeIdx, 1);
          if (afeIdx < bookmark) bookmark--;
          continue;
        }
        if (afeIdx === -1) {
          // remove from open, keep nodeIdx pointing correctly
          this.removeOpen(nodeIdx);
          continue;
        }
        // Create a clone, replace in afe and open
        const clone = mkElement(node.name, node.attrs.slice());
        this.afe[afeIdx] = clone;
        this.replaceOpen(nodeIdx, clone);
        node = clone;
        if (lastNode === furthestBlock) {
          bookmark = afeIdx + 1;
        }
        appendChild(node, lastNode);
        lastNode = node;
      }
      // Step 4.12: place lastNode at the appropriate place in the common
      // ancestor (foster-parented when the ancestor is a table section).
      this.fosterOrAppend(commonAncestor, lastNode);
      // Step 4.13: clone formatting element
      const feClone = mkElement(formattingElement.name, formattingElement.attrs.slice());
      // Step 4.14: move furthestBlock children to clone
      adoptChildren(feClone, furthestBlock.children);
      furthestBlock.children = [];
      // Step 4.15: append clone to furthestBlock
      appendChild(furthestBlock, feClone);
      // Step 4.16/4.17: fix active formatting list
      this.removeFromAfe(formattingElement);
      // bookmark may be stale after removal; clamp
      if (bookmark > this.afe.length) bookmark = this.afe.length;
      this.afe.splice(bookmark, 0, feClone);
      // Step 4.18/4.19: fix open elements stack
      const feStackIdx = this.open.indexOf(formattingElement);
      if (feStackIdx !== -1) this.removeOpen(feStackIdx);
      const fbStackIdx = this.open.indexOf(furthestBlock);
      this.insertOpen(fbStackIdx + 1, feClone);
    }
  }

  // --- finishing -----------------------------------------------------------

  /**
   * Fill each `<selectedcontent>` with a deep clone of its select's currently
   * selected option (the first `<option selected>`, else the first option).
   */
  private populateSelectedContent(): void {
    if (!this.hasSelectedContent) return;
    // The element children of `el` that belong to `select` (not nested selects).
    const ownChildren = (select: MElement, el: MElement): Array<MElement> =>
      Arr.filter(
        Arr.filter(el.children, isElementNode),
        (c) => c.name !== "select" || c === select,
      );
    // The select's options in tree order.
    const optionsOf = (select: MElement, el: MElement): Array<MElement> =>
      Arr.flatMap(ownChildren(select, el), (c) =>
        c.name === "option" && c.ns === HTML_NS
          ? [c, ...optionsOf(select, c)]
          : optionsOf(select, c),
      );
    const findSelected = (select: MElement): Option.Option<MElement> => {
      const options = optionsOf(select, select);
      return Option.orElse(
        Arr.findFirst(options, (o) => o.attrs.some((a) => a.name === "selected")),
        () => Arr.head(options),
      );
    };
    const fill = (select: MElement, opt: MElement): void => {
      const walk = (el: MElement): void =>
        Arr.forEach(ownChildren(select, el), (c) => {
          if (c.name === "selectedcontent" && c.ns === HTML_NS) {
            adoptChildren(c, Arr.map(opt.children, cloneMNode));
          } else {
            walk(c);
          }
        });
      walk(select);
    };
    const visit = (el: MElement): void => {
      if (el.name === "select" && el.ns === HTML_NS) {
        const opt = findSelected(el);
        if (Option.isSome(opt)) fill(el, opt.value);
      }
      Arr.forEach(Arr.filter(el.children, isElementNode), visit);
    };
    Arr.forEach(Arr.filter(this.topLevel, isElementNode), visit);
  }

  /** The end-of-input steps both {@link finish} and {@link finishFragment} take first. */
  private closeAtEof(): void {
    // Close any templates still open at EOF (the "in template" EOF rule) so a
    // synthesized body never lands inside template contents. Only HTML templates
    // carry a template insertion mode (a foreign <svg template> does not).
    // Each template insertion mode closes one open HTML <template> (a template
    // fragment context has a mode but no element, so it closes nothing).
    Arr.forEach(this.templateModes, () => {
      if (Arr.some(this.open, isHtmlTemplate)) this.popOpenThrough(isHtmlTemplate);
    });
    this.templateModes.splice(0);

    // An unclosed raw-text/rcdata element (e.g. <script> with no </script>) is
    // popped at EOF (the "text" insertion mode's EOF rule) so that nothing nests
    // inside it.
    this.popOpenWhile((el) => this.isRawTextName(el.name));
  }

  /** The fragment case's result: the root element's children (WHATWG step 15). */
  finishFragment(): ReadonlyArray<HtmlNode> {
    this.closeAtEof();
    this.populateSelectedContent();
    const root = this.htmlEl;
    if (Option.isNone(root)) return [];
    const built = freeze(root.value);
    return isHtmlElement(built) ? built.children : [];
  }

  finish(): HtmlDocument {
    this.closeAtEof();

    // Ensure a minimal valid document exists (but never add a <body> to a
    // frameset document).
    this.ensureHtml();
    if (Option.isNone(this.headEl)) this.ensureHead();
    const isFrameset =
      this.mode === "inFrameset" ||
      this.mode === "afterFrameset" ||
      this.mode === "afterAfterFrameset";
    if (Option.isNone(this.bodyEl) && !isFrameset) this.ensureBody();

    this.populateSelectedContent();

    return Nodes.htmlDocument(this.documentMode, this.doctype, Arr.map(this.topLevel, freeze));
  }
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

const sameAttrs = (a: ReadonlyArray<HtmlAttribute>, b: ReadonlyArray<HtmlAttribute>): boolean =>
  a.length === b.length &&
  Arr.every(a, (x) => {
    const y = b.find((z) => z.name === x.name);
    return y !== undefined && y.value === x.value;
  });

const mergeAttrs = (el: MElement, attrs: ReadonlyArray<HtmlAttribute>): void =>
  Arr.forEach(attrs, (a) => {
    if (!el.attrs.some((x) => x.name === a.name)) el.attrs.push(a);
  });

/** Make `children` the children of `parent`. */
const adoptChildren = (parent: MElement, children: Array<MNode>): void => {
  parent.children = children;
  for (const child of children) if (isElementNode(child)) child.parent = parent;
};

/** A deep copy of an element; leaves are immutable, so the copy shares them. */
const cloneMNode = (node: MNode): MNode => {
  if (!isElementNode(node)) return node;
  const el = mkElement(node.name, node.attrs.slice(), node.ns);
  adoptChildren(el, Arr.map(node.children, cloneMNode));
  return el;
};

/** The {@link HtmlNamespace} of a namespace URI. */
const namespaceOf = (ns: string): HtmlNamespace =>
  ns === HTML_NS ? "html" : ns === SVG_NS ? "svg" : "mathml";

/**
 * The final element for `el`, given its children's final nodes. An HTML
 * `<template>`'s children are its template contents.
 */
const freezeElement = (el: MElement, children: ReadonlyArray<HtmlNode>): HtmlElement =>
  isHtmlTemplate(el)
    ? Nodes.htmlElement(
        "html",
        el.name,
        el.attrs,
        [],
        Option.some(Nodes.htmlTemplateContent(children)),
      )
    : Nodes.htmlElement(namespaceOf(el.ns), el.name, el.attrs, children, Option.none());

/**
 * The final node for a working-tree node: leaves are final already; an
 * element is built post-order, iteratively so a deep tree can't overflow the
 * stack. Each element's children array becomes its final node's: the walk
 * replaces the working elements in it with their final nodes, so it allocates
 * nothing but the elements themselves. Attribute arrays are handed over as
 * they are (nothing mutates them once parsing is done). The working tree is
 * spent afterwards.
 */
const freeze = (root: MNode): HtmlNode => {
  if (!isElementNode(root)) return root;
  // The elements being built, outermost first, and where each is in its children.
  const elements: Array<MElement> = [root];
  const positions: Array<number> = [0];
  for (let depth = 0; depth >= 0;) {
    const el = elements[depth];
    if (el === undefined) break;
    const children = el.children;
    let i = positions[depth] ?? 0;
    let next = children[i];
    while (next !== undefined && !isElementNode(next)) next = children[++i];
    if (next !== undefined) {
      positions[depth] = i;
      elements[++depth] = next;
      positions[depth] = 0;
      continue;
    }
    // The walk above found no working element left in `children`: each was
    // replaced by its final node when it was done (below).
    if (!isFrozen(children)) break;
    const done = freezeElement(el, children);
    depth--;
    const parent = elements[depth];
    if (parent === undefined) return done;
    const at = positions[depth] ?? 0;
    parent.children[at] = done;
    positions[depth] = at + 1;
  }
  // Unreachable: the loop returns when it finishes the root.
  return freezeElement(root, []);
};

// -----------------------------------------------------------------------------
// Public driver
// -----------------------------------------------------------------------------

/**
 * Build a full HTML document (with implicit html/head/body) from a stream of
 * HTML-mode SAX events. Never fails on malformed markup; the error channel
 * carries only the input stream's own failures.
 *
 * @since 0.1.0
 * @category parsing
 */
export const buildDocument = <E, R>(
  events: Stream.Stream<SaxEvent, E, R>,
  options?: {
    readonly limits?: Partial<Limits>;
    readonly scripting?: boolean;
  },
): Effect.Effect<HtmlDocument, SaxError | E, R> =>
  withCurrentLimits(
    (limits) =>
      Effect.gen(function* () {
        const builder = new HtmlTreeBuilder({
          limits: resolveLimits(limits),
          scripting: options?.scripting ?? false,
        });
        yield* acceptAll(events, (ev) => builder.accept(ev));
        return builder.finish();
      }),
    options?.limits,
  );

/** Options for the coupled string drivers. */
interface StringBuildOptions {
  readonly entities?: Record<string, string>;
  readonly limits?: Partial<Limits>;
  readonly scripting?: boolean;
}

/**
 * The tokenizer and a tree builder in lockstep: after each event the builder
 * tells the tokenizer whether it is inside foreign content, so
 * raw-text/rcdata elements (title/style/script/textarea/plaintext) inside
 * SVG/MathML are parsed as ordinary elements.
 */
class Coupled {
  readonly builder: HtmlTreeBuilder;
  private readonly opts: ResolvedOptions;
  private readonly lexer: Lexer;
  private readonly guard: Guard;

  constructor(options: StringBuildOptions, context?: FragmentContext) {
    const opts = resolveSaxOptions({ ...options, mode: "html" });
    this.opts = opts;
    this.lexer = new Lexer({
      mode: "html",
      entities: opts.entities,
      content: false,
      scripting: opts.scripting,
    });
    this.guard = new Guard(opts.limits, false);
    this.builder = new HtmlTreeBuilder({ limits: opts.limits, scripting: opts.scripting }, context);
    if (context !== undefined && context.ns === HTML_NS) this.lexer.startInContext(context.name);
    this.lexer.suppressRawText = this.builder.currentIsForeignContent();
  }

  /** Read a chunk, as far as its tokens are complete (all of it, if it is the `last`): the limit it breaks, if any. */
  write(chunk: string, last: boolean): LimitExceeded | null {
    const { builder, guard, lexer, opts } = this;
    const over = guard.input(chunk.length, lexer);
    if (over !== null) return over;
    lexer.push(chunk);
    if (last) lexer.close();
    const plainText = opts.whitespace === "preserve" && !opts.dropWhitespaceOnlyText;
    // One exception boundary around the whole loop, not a closure per token.
    const failed = tryDrive(() => {
      // One token at a time, so the builder can switch raw text off in between.
      for (let outs = lexer.pull(); outs !== null; outs = lexer.pull()) {
        for (const o of outs) {
          if (isFault(o)) continue; // HTML mode never faults
          const limit = guard.event(o);
          if (limit !== null) return limit;
          // The lexer's event is the builder's input unless a whitespace
          // policy rewrites (or drops) text.
          const ev = plainText ? o : convertLexEvent(o, opts);
          if (ev !== null) builder.accept(ev);
          lexer.suppressRawText = builder.currentIsForeignContent();
        }
      }
      return null;
    });
    return failed ?? (last ? null : guard.pending(lexer));
  }
}

/** Run a {@link Coupled} tokenizer and tree builder over a string. */
const runCoupled = <A>(
  input: string,
  options: StringBuildOptions | undefined,
  context: FragmentContext | undefined,
  result: (builder: HtmlTreeBuilder) => A,
): Effect.Effect<A, SaxError> =>
  withCurrentLimits((limits) => {
    const coupled = new Coupled({ ...options, limits }, context);
    const failed = coupled.write(input, true);
    return failed === null ? Effect.succeed(result(coupled.builder)) : Effect.fail(failed);
  }, options?.limits);

/**
 * Build an HTML document from a stream of text, with the tokenizer and tree
 * builder coupled as in {@link buildDocumentString}: however the text is
 * split, the document is the one it builds from the whole.
 *
 * @since 0.8.0
 * @category parsing
 */
export const buildDocumentStream = <E, R>(
  input: Stream.Stream<string, E, R>,
  options?: StringBuildOptions,
): Effect.Effect<HtmlDocument, SaxError | E, R> =>
  withCurrentLimits(
    (limits) =>
      Effect.suspend(() => {
        const coupled = new Coupled({ ...options, limits });
        const write = (chunk: string, last: boolean) =>
          Effect.suspend(() => {
            const over = coupled.write(chunk, last);
            return over === null ? Effect.void : Effect.fail(over);
          });
        return Stream.runForEachArray(input, (chunks) => write(chunks.join(""), false)).pipe(
          Effect.andThen(write("", true)),
          Effect.map(() => coupled.builder.finish()),
        );
      }),
    options?.limits,
  );

/**
 * Build an HTML document from a string with the tokenizer and tree builder
 * coupled: after each event the builder tells the tokenizer whether it is inside
 * foreign content, so raw-text/rcdata elements (title/style/script/textarea/
 * plaintext) inside SVG/MathML are parsed as ordinary elements.
 *
 * @since 0.1.0
 * @category parsing
 */
export const buildDocumentString = (
  input: string,
  options?: StringBuildOptions,
): Effect.Effect<HtmlDocument, SaxError> =>
  runCoupled(input, options, undefined, (builder) => builder.finish());

/**
 * Parse an HTML fragment from a string with the WHATWG fragment parsing
 * algorithm, in the given context element: the nodes a browser's
 * `innerHTML` setter would put in that element.
 *
 * @since 0.1.0
 * @category parsing
 */
export const buildFragmentString = (
  input: string,
  context: FragmentContext,
  options?: StringBuildOptions,
): Effect.Effect<ReadonlyArray<HtmlNode>, SaxError> =>
  runCoupled(input, options, context, (builder) => builder.finishFragment());
