/**
 * The categories of tag names HTML tree construction asks about, as flags.
 */
import { rawTextElements, rcdataElements, voidElements } from "../../Html/Tokenizer.ts";
import {
  FOREIGN_BREAKOUT as FOREIGN_BREAKOUT_TAGS,
  MATHML_TEXT_IP as MATHML_TEXT_IP_TAGS,
} from "../foreign.ts";
import { flagsOf, tagFlags, tagSet, union } from "../tagSet.ts";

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
// elements (their <p>/list-item/heading closing has already run by this
// point). `hr` is one too: it closes the <p> itself and pops itself, leaving
// the formatting list alone.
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
  "hr",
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

// Table elements whose content is foster-parented out of the table.
const FOSTER_TARGETS_TAGS = tagSet("table", "tbody", "tfoot", "thead", "tr");

// Every category above as one bit of a tag name's flag word: a single map
// lookup per name (or none, for an open element, which carries its flags)
// answers each membership test, where the scope walks used to look a name up
// in a table per element per test.
export const VOID = 1 << 0;
export const RAW_TEXT = 1 << 1;
export const RCDATA = 1 << 2;
export const FORMATTING = 1 << 3;
export const SPECIAL = 1 << 4;
export const HEADINGS = 1 << 5;
export const HEAD_CONTENT = 1 << 6;
export const BLOCK_END = 1 << 7;
export const BLOCK_INSERT = 1 << 8;
export const CLOSES_P = 1 << 9;
export const DEFAULT_SCOPE = 1 << 10;
export const BUTTON_SCOPE = 1 << 11;
export const LIST_ITEM_SCOPE = 1 << 12;
export const AAA_SCOPE = 1 << 13;
export const IMPLIED_END = 1 << 14;
export const IMPLIED_END_THOROUGH = 1 << 15;
export const TABLE_SCOPE = 1 << 16;
export const TABLE_CONTEXT = 1 << 17;
export const TABLE_BODY_CONTEXT = 1 << 18;
export const TABLE_ROW_CONTEXT = 1 << 19;
export const STRAY_TABLE_TAGS = 1 << 20;
export const SELECT_TABLE_TAGS = 1 << 21;
export const FRAMESET_NOT_OK = 1 << 22;
export const FOSTER_TARGETS = 1 << 23;
export const MATHML_TEXT_IP = 1 << 24;
export const FOREIGN_BREAKOUT = 1 << 25;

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
export const tagFlagsOf = (name: string): number => flagsOf(TAG_FLAGS, name);

/** Is a tag name in any of the categories in `mask`? */
export const isTag = (mask: number, name: string): boolean => (tagFlagsOf(name) & mask) !== 0;
