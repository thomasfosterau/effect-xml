/**
 * The rules for tokens in foreign (SVG / MathML) content.
 */
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { HTML_NS, MATHML_NS, SVG_NS } from "../../Html/Namespaces.ts";
import { adjustForeignAttrs, svgTagName } from "../foreign.ts";
import { insertElement, insertText } from "./insert.ts";
import { adjustedCurrent, popOpen, popOpenWhile, truncateOpen } from "./stack.ts";
import type { Attributes, Outcome, TreeState } from "./state.ts";
import { FOREIGN_BREAKOUT, isTag } from "./tags.ts";
import { type MElement, isHTMLIntegrationPoint, isMathMLTextIP } from "./workingTree.ts";

/**
 * Whether the current node is in foreign content where HTML raw-text/rcdata
 * elements should NOT trigger their raw tokenizer state (i.e. a foreign
 * element that is not an integration point). Used by the coupled driver.
 */
export const currentIsForeignContent = (state: TreeState): boolean => {
  const c = adjustedCurrent(state);
  return c !== null && c.ns !== HTML_NS && !isHTMLIntegrationPoint(c) && !isMathMLTextIP(c);
};

/**
 * Whether the current token should be processed with foreign-content rules
 * rather than the current insertion mode (per the WHATWG tree-construction
 * dispatcher).
 */
export const usesForeignRules = (
  node: MElement, // the adjusted current node
  kind: "start" | "end" | "char",
  startName?: string,
): boolean => {
  if (node.ns === HTML_NS) return false;
  if (isMathMLTextIP(node)) {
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
  if (isHTMLIntegrationPoint(node)) {
    if (kind === "char" || kind === "start") return false;
  }
  return true;
};

/** Insert a foreign (SVG/MathML) element in the namespace of the current node. */
const insertForeignElement = (
  state: TreeState,
  name: string,
  attrs: Attributes,
  ns: string,
): void => {
  const tag = ns === SVG_NS ? svgTagName(name) : name;
  insertElement(state, tag, adjustForeignAttrs(attrs, ns), ns);
  if (state.selfClosing) popOpen(state);
};

export const foreignText = (state: TreeState, data: string): void => {
  if (/[^\t\n\f\r ]/.test(data)) state.framesetOk = false;
  // U+0000 in foreign content becomes U+FFFD.
  insertText(state, data.replaceAll("\u0000", "\uFFFD"));
};

/** A start tag in foreign content whose adjusted current node is `node`. */
export const foreignStart = (
  state: TreeState,
  node: MElement,
  name: string,
  attrs: Attributes,
): Outcome => {
  const isFontBreakout =
    name === "font" &&
    attrs.some((a) => a.name === "color" || a.name === "face" || a.name === "size");
  if (isTag(FOREIGN_BREAKOUT, name) || isFontBreakout) {
    // Pop foreign elements until we're back at an HTML element or an
    // integration point, then reprocess the token with HTML rules.
    popOpenWhile(
      state,
      (el) => el.ns !== HTML_NS && !isMathMLTextIP(el) && !isHTMLIntegrationPoint(el),
    );
    return "reprocess";
  }
  insertForeignElement(state, name, attrs, node.ns);
  return "done";
};

const hasIntegrationPointAbove = (state: TreeState, idx: number): boolean =>
  Arr.some(state.open, (el, i) => i > idx && (isHTMLIntegrationPoint(el) || isMathMLTextIP(el)));

/** An end tag in foreign content. */
export const foreignEnd = (state: TreeState, name: string): Outcome => {
  // Walk up the stack of open elements (bottommost first) to the first node
  // that matches the end tag or sits directly on an HTML element; reaching the
  // topmost element ends the walk without a match.
  const stop = Arr.findLastIndex(
    state.open,
    (el, i) => i > 0 && (el.name.toLowerCase() === name || state.open[i - 1]?.ns === HTML_NS),
  );
  if (Option.isNone(stop)) return "done";
  const idx = stop.value;
  if (state.open[idx]?.name.toLowerCase() === name) {
    truncateOpen(state, idx);
    return "done";
  }
  // The next element up is HTML: process the end tag with HTML rules. An
  // HTML breakout tag (e.g. </p>) abandons the intervening foreign subtree
  // first, unless an integration point intervenes (then scope handles it).
  if (isTag(FOREIGN_BREAKOUT, name) && !hasIntegrationPointAbove(state, idx - 1)) {
    truncateOpen(state, idx);
  }
  return "reprocess";
};
