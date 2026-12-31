import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { HTML_NS } from "../../Html/Namespaces.ts";
import * as Nodes from "../nodes.ts";
import { current, pushOpen } from "./stack.ts";
import type { Attributes, TreeState } from "./state.ts";
import {
  type MElement,
  type MNode,
  appendChild,
  detach,
  insertBefore,
  isElementNode,
  isFosterTarget,
  isHtmlTemplate,
  mkElement,
} from "./workingTree.ts";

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

/** The topmost HTML <template> or <table> on the stack (the foster-parenting anchor). */
const fosterAnchor = (state: TreeState): Option.Option<StackEntry> =>
  Array.findLast(state.open, (el, index) =>
    isHtmlTemplate(el) || el.name === "table" ? Option.some({ el, index }) : Option.none(),
  );

/** The "appropriate place for inserting a node", honouring foster parenting. */
const appropriatePlace = (state: TreeState): InsertionPlace => {
  // Foster parenting only applies when the current node is itself a table
  // section element; content nested in (e.g. fostered foreign) elements is
  // inserted normally even while foster parenting is enabled.
  const cur = current(state);
  if (cur === null) return TOP_LEVEL;
  if (!state.foster || !isFosterTarget(cur)) return { kind: "append", parent: cur };
  const anchor = fosterAnchor(state);
  if (Option.isNone(anchor)) return { kind: "append", parent: cur };
  const { el, index } = anchor.value;
  // A template lower than any table: foster into its contents.
  if (isHtmlTemplate(el)) return { kind: "append", parent: el };
  if (el.parent !== null) return { kind: "before", parent: el.parent, before: el };
  return appendTo(state.open[index - 1]);
};

/**
 * Whether the appropriate place for inserting a node is the end of the
 * current node `cur` (the usual case: no foster parenting applies), which
 * is checked without building an {@link InsertionPlace}.
 */
const appendsTo = (state: TreeState, cur: MElement | null): cur is MElement =>
  cur !== null && !(state.foster && isFosterTarget(cur));

export const insert = (state: TreeState, node: MNode): void => {
  const target = current(state);
  if (appendsTo(state, target)) {
    appendChild(target, node);
    return;
  }
  const place = appropriatePlace(state);
  if (place.kind === "topLevel") {
    if (isElementNode(node)) detach(node);
    state.topLevel.push(node);
  } else if (place.kind === "append") {
    appendChild(place.parent, node);
  } else {
    insertBefore(place.parent, node, place.before);
  }
};

export const insertElement = (
  state: TreeState,
  name: string,
  attrs: Attributes,
  ns: string = HTML_NS,
): MElement => {
  const el = mkElement(name, attrs, ns);
  if (name === "selectedcontent") state.hasSelectedContent = true;
  insert(state, el);
  pushOpen(state, el);
  return el;
};

/** Insert character data, merging with the adjacent preceding text node (DOM coalescing). */
export const insertText = (state: TreeState, data: string): void => {
  const target = current(state);
  if (appendsTo(state, target)) {
    Nodes.appendHtmlText(target.children, data);
    return;
  }
  const place = appropriatePlace(state);
  if (place.kind === "topLevel") {
    Nodes.appendHtmlText(state.topLevel, data);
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
};

/** Insert a node into a target, foster-parenting if the target is a table section. */
export const fosterOrAppend = (state: TreeState, target: MElement, node: MNode): void => {
  const anchor = isFosterTarget(target) ? fosterAnchor(state) : Option.none<StackEntry>();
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
    const prev = state.open[index - 1];
    if (prev) appendChild(prev, node);
  }
};
