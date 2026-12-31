import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { HTML_NS, SVG_NS } from "../../Html/Namespaces.ts";
import type { HtmlElement, HtmlNamespace, HtmlNode } from "../../Html/Node.ts";
import * as Nodes from "../nodes.ts";
import { type MElement, type MNode, isElementNode, isHtmlTemplate } from "./workingTree.ts";

/** Are all of `children` final nodes (none a working element)? */
const isFrozen = (children: ReadonlyArray<MNode>): children is ReadonlyArray<HtmlNode> =>
  !Array.some(children, isElementNode);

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
export const freeze = (root: MNode): HtmlNode => {
  if (!isElementNode(root)) return root;
  // The elements being built, outermost first, and where each is in its children.
  const elements: Array<MElement> = [root];
  const positions: Array<number> = [0];
  for (let depth = 0; depth >= 0;) {
    const el = elements[depth];
    if (el === undefined) break;
    const children = el.children;
    let position = positions[depth] ?? 0;
    let next = children[position];
    while (next !== undefined && !isElementNode(next)) next = children[++position];
    if (next !== undefined) {
      positions[depth] = position;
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
