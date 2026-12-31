/**
 * The mutable tree the HTML tree builder works on. The adoption agency
 * algorithm and foster parenting reparent and clone elements, so elements are
 * mutable, with parent pointers, until `freeze.ts` converts them. Everything
 * else (attributes, text, comments) is its final node straight away.
 */
import * as Array from "effect/Array";
import { HTML_NS, MATHML_NS, SVG_NS } from "../../Html/Namespaces.ts";
import type { HtmlAttribute, HtmlNode } from "../../Html/Node.ts";
import type { Attributes } from "./state.ts";
import { FOSTER_TARGETS, HEADINGS, MATHML_TEXT_IP, SPECIAL, tagFlagsOf } from "./tags.ts";

/**
 * An element of the working tree. Its attributes and leaf children are
 * already the final, immutable nodes (no algorithm step changes them; a text
 * node that grows is replaced), so only elements are converted at the end.
 */
export interface MElement {
  readonly _tag: "MElement";
  name: string;
  /** Element namespace URI (HTML by default; SVG/MathML for foreign content). */
  ns: string;
  /** The tag-category flags of `name` (see `tagFlagsOf`), looked up once. */
  readonly flags: number;
  attrs: Attributes;
  children: Array<MNode>;
  /** Per-node working state, `null` at the top, as `current` in `stack.ts` (see there). */
  parent: MElement | null;
}

/**
 * A node of the working tree: a working element, or a final node, which has
 * no parent pointer. During construction the final nodes are leaves (text and
 * comments); {@link freeze} replaces each working element with its final
 * {@link HtmlElement} in place.
 */
export type MNode = MElement | HtmlNode;

export const mkElement = (name: string, attrs: Attributes, ns: string = HTML_NS): MElement => ({
  _tag: "MElement",
  name,
  ns,
  flags: tagFlagsOf(name),
  attrs,
  children: [],
  parent: null,
});

export const isElementNode = (node: MNode): node is MElement => node._tag === "MElement";

export const detach = (node: MElement): void => {
  const parent = node.parent;
  if (parent === null) return;
  const found = parent.children.indexOf(node);
  if (found !== -1) parent.children.splice(found, 1);
  node.parent = null;
};

export const appendChild = (parent: MElement, node: MNode): void => {
  if (isElementNode(node)) {
    detach(node);
    node.parent = parent;
  }
  parent.children.push(node);
};

export const insertBefore = (parent: MElement, node: MNode, ref: MNode): void => {
  if (isElementNode(node)) detach(node);
  const idx = parent.children.indexOf(ref);
  if (idx === -1) parent.children.push(node);
  else parent.children.splice(idx, 0, node);
  if (isElementNode(node)) node.parent = parent;
};

/** Is an element's tag name (whatever its namespace) in any of the categories in `mask`? */
export const isEl = (mask: number, el: MElement): boolean => (el.flags & mask) !== 0;

/** Is an element a heading (`h1`–`h6`)? */
export const isHeading = (el: MElement): boolean => isEl(HEADINGS, el);

export const isHtmlTemplate = (el: MElement): boolean =>
  el.name === "template" && el.ns === HTML_NS;

export const isFosterTarget = (el: MElement): boolean =>
  el.ns === HTML_NS && isEl(FOSTER_TARGETS, el);

export const isMathMLTextIP = (el: MElement): boolean =>
  el.ns === MATHML_NS && isEl(MATHML_TEXT_IP, el);

export const isHTMLIntegrationPoint = (el: MElement): boolean => {
  if (el.ns === MATHML_NS && el.name === "annotation-xml") {
    const enc = el.attrs.find((attr) => attr.name === "encoding")?.value.toLowerCase();
    return enc === "text/html" || enc === "application/xhtml+xml";
  }
  return (
    el.ns === SVG_NS && (el.name === "foreignObject" || el.name === "desc" || el.name === "title")
  );
};

/** Whether an element is in the "special" category (namespace-aware). */
export const isSpecialElement = (el: MElement): boolean => {
  if (el.ns === HTML_NS) return isEl(SPECIAL, el);
  // Foreign elements are special only at the integration points.
  return isHTMLIntegrationPoint(el) || isMathMLTextIP(el);
};

export const sameAttrs = (
  left: ReadonlyArray<HtmlAttribute>,
  right: ReadonlyArray<HtmlAttribute>,
): boolean =>
  left.length === right.length &&
  Array.every(left, (htmlAttribute) => {
    const findResult = right.find((last) => last.name === htmlAttribute.name);
    return findResult !== undefined && findResult.value === htmlAttribute.value;
  });

export const mergeAttrs = (el: MElement, attrs: ReadonlyArray<HtmlAttribute>): void =>
  Array.forEach(attrs, (attr) => {
    if (!el.attrs.some((htmlAttribute) => htmlAttribute.name === attr.name)) el.attrs.push(attr);
  });

/** Make `children` the children of `parent`. */
export const adoptChildren = (parent: MElement, children: Array<MNode>): void => {
  parent.children = children;
  for (const child of children) if (isElementNode(child)) child.parent = parent;
};

/** A deep copy of an element; leaves are immutable, so the copy shares them. */
export const cloneMNode = (node: MNode): MNode => {
  if (!isElementNode(node)) return node;
  const el = mkElement(node.name, node.attrs.slice(), node.ns);
  adoptChildren(el, Array.map(node.children, cloneMNode));
  return el;
};
