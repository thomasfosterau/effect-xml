import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { MATHML_NS, SVG_NS } from "../../Html/Namespaces.ts";
import { adjustForeignAttrs } from "../foreign.ts";
import { adoptionAgency, anyOtherEndTag } from "./adoptionAgency.ts";
import {
  clearFormattingToMarker,
  lastFormatting,
  pushFormatting,
  reconstructFormatting,
  removeFromAfe,
} from "./formatting.ts";
import { insertElement } from "./insert.ts";
import {
  closeP,
  current,
  generateImpliedEndTags,
  hasInScope,
  inScope,
  popOpen,
  popOpenThrough,
  popUntilIncluding,
  removeOpen,
  templateOpen,
} from "./stack.ts";
import { type Attributes, MARKER, type TreeState, isFosteringMode } from "./state.ts";
import {
  BLOCK_END,
  BLOCK_INSERT,
  BUTTON_SCOPE,
  CLOSES_P,
  DEFAULT_SCOPE,
  FORMATTING,
  FRAMESET_NOT_OK,
  HEADINGS,
  LIST_ITEM_SCOPE,
  STRAY_TABLE_TAGS,
  VOID,
  isTag,
} from "./tags.ts";
import { isHeading, isSpecialElement } from "./workingTree.ts";

const inTableContext = (state: TreeState): boolean =>
  Array.some(
    state.open,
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

/** Whether a tag's attributes have `type=hidden`, which `<input>` is treated differently for. */
export const isHiddenInput = (attrs: Attributes): boolean =>
  attrs.some((attr) => attr.name === "type" && attr.value.toLowerCase() === "hidden");

/** An `<option>` start tag: closes an open option first. */
export const insertOption = (state: TreeState, attrs: Attributes): void => {
  if (current(state)?.name === "option") popOpen(state);
  reconstructFormatting(state);
  insertElement(state, "option", attrs);
};

/** An `<optgroup>` start tag: closes an open option / optgroup first. */
export const insertOptgroup = (state: TreeState, attrs: Attributes): void => {
  if (current(state)?.name === "option") popOpen(state);
  if (current(state)?.name === "optgroup") popOpen(state);
  reconstructFormatting(state);
  insertElement(state, "optgroup", attrs);
};

const closeListItem = (state: TreeState, names: ReadonlyArray<string>): void => {
  // The innermost list item of the given kind, unless a special element (other
  // than address/div/p) comes first.
  const found = Array.findLast(
    state.open,
    (el) =>
      names.includes(el.name) ||
      (isSpecialElement(el) && el.name !== "p" && el.name !== "address" && el.name !== "div"),
  );
  if (Option.isSome(found) && names.includes(found.value.name)) {
    generateImpliedEndTags(state, found.value.name);
    popUntilIncluding(state, found.value.name);
  }
};

/** Whether a tag is an `<input>` other than `type=hidden`. */
const isVisibleInput = (name: string, attrs: Attributes): boolean =>
  name === "input" && !isHiddenInput(attrs);

/** A `<form>` start tag: only one open form outside templates (the form element pointer). */
const startForm = (state: TreeState, attrs: Attributes): void => {
  if (Option.isSome(state.formEl) && !templateOpen(state)) return;
  if (hasInScope(state, "p", BUTTON_SCOPE)) closeP(state);
  const el = insertElement(state, "form", attrs);
  if (!templateOpen(state)) state.formEl = Option.some(el);
};

/** A `<button>` start tag: a `<button>` in scope is closed first. */
const startButton = (state: TreeState, attrs: Attributes): void => {
  if (hasInScope(state, "button", DEFAULT_SCOPE)) {
    generateImpliedEndTags(state);
    popUntilIncluding(state, "button");
  }
  reconstructFormatting(state);
  insertElement(state, "button", attrs);
};

/** An `<svg>` or `<math>` start tag: the root of a foreign subtree. */
const startForeign = (state: TreeState, name: string, attrs: Attributes, ns: string): void => {
  reconstructFormatting(state);
  insertElement(state, name, adjustForeignAttrs(attrs, ns), ns);
  if (state.selfClosing) popOpen(state);
};

/** The start tags with steps of their own that insert the element; false for any other tag. */
const startSpecific = (state: TreeState, name: string, attrs: Attributes): boolean => {
  switch (name) {
    case "form":
      startForm(state, attrs);
      return true;
    case "applet":
    case "marquee":
    case "object":
      reconstructFormatting(state);
      insertElement(state, name, attrs);
      state.afe.push(MARKER);
      state.framesetOk = false;
      return true;
    case "button":
      startButton(state, attrs);
      return true;
    case "table":
      insertElement(state, "table", attrs);
      state.mode = "inTable";
      return true;
    case "select":
      reconstructFormatting(state);
      insertElement(state, "select", attrs);
      state.mode = inTableContext(state) ? "inSelectInTable" : "inSelect";
      return true;
    case "svg":
      startForeign(state, name, attrs, SVG_NS);
      return true;
    case "math":
      startForeign(state, name, attrs, MATHML_NS);
      return true;
    case "optgroup":
      insertOptgroup(state, attrs);
      return true;
    case "option":
      insertOption(state, attrs);
      return true;
    // Ruby annotation tags close open ruby sub-parts (generate implied end tags).
    case "rb":
    case "rtc":
      generateImpliedEndTags(state);
      insertElement(state, name, attrs);
      return true;
    case "rp":
    case "rt":
      generateImpliedEndTags(state, "rtc");
      insertElement(state, name, attrs);
      return true;
    default:
      return false;
  }
};

/** An `<a>` start tag: an `<a>` still in the active formatting list is closed first. */
const closeAnchor = (state: TreeState): void => {
  const existing = lastFormatting(state, "a");
  if (Option.isNone(existing)) return;
  adoptionAgency(state, "a");
  removeFromAfe(state, existing.value);
  const index = state.open.indexOf(existing.value);
  if (index !== -1) removeOpen(state, index);
};

/** Close the open elements a start tag can't nest in (an `li` in an `li`, a heading in a heading, …). */
const closeForStart = (state: TreeState, name: string): void => {
  if (name === "li") {
    closeListItem(state, ["li"]);
  } else if (name === "dd" || name === "dt") {
    closeListItem(state, ["dd", "dt"]);
  } else if (name === "a") {
    closeAnchor(state);
  } else if (name === "nobr") {
    if (hasInScope(state, "nobr", DEFAULT_SCOPE)) adoptionAgency(state, "nobr");
  } else if (isTag(HEADINGS, name)) {
    const cur = current(state);
    if (cur !== null && isHeading(cur)) popOpen(state);
  }
};

/** Insert the element of a start tag with no steps of its own, by its category. */
const insertGeneric = (state: TreeState, name: string, attrs: Attributes): void => {
  // Block elements are inserted without reconstructing active formatting.
  if (isTag(BLOCK_INSERT, name)) {
    insertElement(state, name, attrs);
    // A void one (`hr`) pops straight back off.
    if (isTag(VOID, name)) popOpen(state);
    return;
  }
  reconstructFormatting(state);
  const el = insertElement(state, name, attrs);
  if (isTag(FORMATTING, name)) pushFormatting(state, el);
  else if (isTag(VOID, name)) popOpen(state);
};

/** A start tag "in body", which most other modes fall back to. */
export const inBodyStart = (state: TreeState, tag: string, attrs: Attributes): void => {
  // <image> is a willful violation: it is treated as <img>.
  const name = tag === "image" ? "img" : tag;

  // Certain start tags make the document no longer frameset-ok, so a later
  // <frameset> can no longer replace the body.
  if (isTag(FRAMESET_NOT_OK, name) || isVisibleInput(name, attrs)) state.framesetOk = false;

  // Stray table-section start tags are ignored in the body.
  if (isTag(STRAY_TABLE_TAGS, name)) return;

  if (isTag(CLOSES_P, name) && hasInScope(state, "p", BUTTON_SCOPE)) {
    // In quirks mode <table> does not close an open <p>.
    if (name !== "table" || state.documentMode !== "quirks") closeP(state);
  }

  // <pre>/<listing>/<textarea> swallow an immediately-following newline.
  if (name === "pre" || name === "listing" || name === "textarea") {
    state.ignoreLeadingNewline = true;
  }

  if (startSpecific(state, name, attrs)) return;
  closeForStart(state, name);
  insertGeneric(state, name, attrs);
};

/** A `</p>` end tag; with no `p` in scope it stands for an empty paragraph. */
const endP = (state: TreeState): void => {
  if (!hasInScope(state, "p", BUTTON_SCOPE)) {
    // Act as if <p></p> — insert an empty paragraph (foster-parented out of
    // a table when in a table insertion mode).
    if (isFosteringMode(state.mode)) state.foster = true;
    insertElement(state, "p", []);
    state.foster = false;
  }
  closeP(state);
};

/** A `</form>` end tag outside templates: removes the form element pointer's element. */
const endForm = (state: TreeState): void => {
  const node = state.formEl;
  state.formEl = Option.none();
  const found = Option.isSome(node) ? state.open.indexOf(node.value) : -1;
  if (found === -1) return;
  generateImpliedEndTags(state);
  removeOpen(state, found);
};

/** Close up to and including the nearest `name` if it is in `scope`: whether it was. */
const closeInScope = (state: TreeState, name: string, scope: number, except?: string): boolean => {
  if (!hasInScope(state, name, scope)) return false;
  generateImpliedEndTags(state, except);
  popUntilIncluding(state, name);
  return true;
};

/** The end tags that close their own element if it is in scope; false for any other tag. */
const endNamed = (state: TreeState, name: string): boolean => {
  if (name === "applet" || name === "marquee" || name === "object") {
    if (closeInScope(state, name, DEFAULT_SCOPE)) clearFormattingToMarker(state);
    return true;
  }
  if (isTag(BLOCK_END, name)) {
    closeInScope(state, name, DEFAULT_SCOPE);
    return true;
  }
  if (name === "li" || name === "dd" || name === "dt") {
    closeInScope(state, name, name === "li" ? LIST_ITEM_SCOPE : DEFAULT_SCOPE, name);
    return true;
  }
  return false;
};

/** A heading end tag: closes the nearest heading of any level if one is in scope. */
const endHeading = (state: TreeState): void => {
  if (!inScope(state, HEADINGS, DEFAULT_SCOPE)) return;
  generateImpliedEndTags(state);
  popOpenThrough(state, isHeading);
};

/** An end tag "in body", which most other modes fall back to. */
export const inBodyEnd = (state: TreeState, name: string): void => {
  if (name === "p" || isTag(FORMATTING, name)) {
    // Before a body exists these end tags don't open one: they're ignored.
    if (Option.isNone(state.bodyEl) && !templateOpen(state)) return;
    if (name === "p") endP(state);
    else adoptionAgency(state, name);
    return;
  }
  if (name === "form" && !templateOpen(state)) {
    endForm(state);
    return;
  }
  if (endNamed(state, name)) return;
  if (isTag(HEADINGS, name)) {
    endHeading(state);
    return;
  }
  // Any other end tag: close the matching open element wherever it is (this
  // also pops head-level rcdata elements like </title> without forcing a body).
  anyOtherEndTag(state, name);
};
