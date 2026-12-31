/**
 * The rules for tokens in foreign (SVG / MathML) content.
 */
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
  const mElement = adjustedCurrent(state);
  return (
    mElement !== null &&
    mElement.ns !== HTML_NS &&
    !isHTMLIntegrationPoint(mElement) &&
    !isMathMLTextIP(mElement)
  );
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
    attrs.some((attr) => attr.name === "color" || attr.name === "face" || attr.name === "size");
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

/** An end tag in foreign content. */
export const foreignEnd = (state: TreeState, name: string): Outcome => {
  // `</br>` and `</p>` abandon the foreign subtree up to an HTML element or
  // an integration point, then use the HTML rules.
  if (name === "br" || name === "p") {
    popOpenWhile(
      state,
      (el) => el.ns !== HTML_NS && !isMathMLTextIP(el) && !isHTMLIntegrationPoint(el),
    );
    return "reprocess";
  }
  // Any other end tag walks up the stack: an HTML element hands it to the HTML
  // rules, a name match pops up to and including it, and running out of
  // foreign elements ignores it.
  for (let index = state.open.length - 1; index >= 0; index--) {
    const el = state.open[index];
    if (el === undefined) return "done";
    if (el.ns === HTML_NS) return "reprocess";
    if (el.name.toLowerCase() === name) {
      truncateOpen(state, index);
      return "done";
    }
  }
  return "done";
};
