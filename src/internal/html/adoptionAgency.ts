/**
 * The adoption agency algorithm, which closes misnested formatting elements:
 * `<b>1<i>2</b>3</i>` becomes `<b>1<i>2</i></b><i>3</i>`.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { lastFormatting, removeFromAfe } from "./formatting.ts";
import { fosterOrAppend } from "./insert.ts";
import {
  current,
  generateImpliedEndTags,
  hasInScope,
  insertOpen,
  popOpen,
  removeOpen,
  replaceOpen,
  truncateOpen,
} from "./stack.ts";
import type { TreeState } from "./state.ts";
import { AAA_SCOPE } from "./tags.ts";
import {
  type MElement,
  adoptChildren,
  appendChild,
  isSpecialElement,
  mkElement,
} from "./workingTree.ts";

export const anyOtherEndTag = (state: TreeState, name: string): void => {
  // The topmost element with this name, unless a special element comes first
  // (then the end tag is ignored).
  const open = state.open;
  let stop = open.length - 1;
  let el = open[stop];
  while (el !== undefined && el.name !== name && !isSpecialElement(el)) el = open[--stop];
  if (el === undefined || el.name !== name) return;
  generateImpliedEndTags(state, name);
  // pop up to and including the element
  truncateOpen(state, stop);
};

/** Where a pass has got to: the node to place next, and where the formatting element's clone goes in the list. */
interface Cursor {
  readonly lastNode: MElement;
  readonly bookmark: number;
}

/**
 * Step 4.11, the inner loop: walk down the stack from the furthest block to the
 * formatting element, cloning each formatting element on the way around what
 * was built so far and dropping every other element from the stack.
 */
const cloneBetween = (
  state: TreeState,
  formattingElement: MElement,
  furthestBlock: MElement,
): Cursor => {
  const { afe, open } = state;
  let bookmark = afe.indexOf(formattingElement);
  let lastNode = furthestBlock;
  let nodeIdx = open.indexOf(furthestBlock);
  for (let inner = 1; ; inner++) {
    nodeIdx--;
    // The formatting element is below the furthest block, so it is reached
    // before the walk runs off the stack.
    const node = open[nodeIdx];
    if (node === undefined || node === formattingElement) return { lastNode, bookmark };
    const afeIdx = afe.indexOf(node);
    if (inner > 3 && afeIdx !== -1) {
      afe.splice(afeIdx, 1);
      if (afeIdx < bookmark) bookmark--;
      continue;
    }
    if (afeIdx === -1) {
      // remove from open, keep nodeIdx pointing correctly
      removeOpen(state, nodeIdx);
      continue;
    }
    // Create a clone, replace in afe and open
    const clone = mkElement(node.name, node.attrs.slice());
    afe[afeIdx] = clone;
    replaceOpen(state, nodeIdx, clone);
    if (lastNode === furthestBlock) bookmark = afeIdx + 1;
    appendChild(clone, lastNode);
    lastNode = clone;
  }
};

/** Steps 4.10–4.19: move the furthest block out of the formatting element, whose clone takes its children. */
const splitAround = (
  state: TreeState,
  formattingElement: MElement,
  furthestBlock: MElement,
  commonAncestor: MElement,
): void => {
  const { lastNode, bookmark } = cloneBetween(state, formattingElement, furthestBlock);
  // Step 4.12: place lastNode at the appropriate place in the common
  // ancestor (foster-parented when the ancestor is a table section).
  fosterOrAppend(state, commonAncestor, lastNode);
  // Step 4.13: clone formatting element
  const feClone = mkElement(formattingElement.name, formattingElement.attrs.slice());
  // Step 4.14: move furthestBlock children to clone
  adoptChildren(feClone, furthestBlock.children);
  furthestBlock.children = [];
  // Step 4.15: append clone to furthestBlock
  appendChild(furthestBlock, feClone);
  // Step 4.16/4.17: fix active formatting list (`splice` clamps a bookmark
  // left past the end by the removal)
  removeFromAfe(state, formattingElement);
  state.afe.splice(bookmark, 0, feClone);
  // Step 4.18/4.19: fix open elements stack
  const feStackIdx = state.open.indexOf(formattingElement);
  if (feStackIdx !== -1) removeOpen(state, feStackIdx);
  insertOpen(state, state.open.indexOf(furthestBlock) + 1, feClone);
};

/** One pass of the outer loop: whether another may be needed. */
const adoptionPass = (state: TreeState, subject: string): boolean => {
  // Step 4.3: formatting element
  const formatting = lastFormatting(state, subject);
  if (Option.isNone(formatting)) {
    anyOtherEndTag(state, subject);
    return false;
  }
  const formattingElement = formatting.value;
  // Step 4.4
  const feOpenIdx = state.open.indexOf(formattingElement);
  if (feOpenIdx === -1) {
    removeFromAfe(state, formattingElement);
    return false;
  }
  // Step 4.5 (a <select> ancestor also bounds the scope, so a formatting
  // element outside an open select is not adopted across it).
  if (!hasInScope(state, formattingElement.name, AAA_SCOPE)) return false;
  // Step 4.7: furthest block
  const furthest = Array.findFirst(
    state.open,
    (el, index) => index > feOpenIdx && isSpecialElement(el),
  );
  // Step 4.8
  if (Option.isNone(furthest)) {
    truncateOpen(state, feOpenIdx);
    removeFromAfe(state, formattingElement);
    return false;
  }
  // Step 4.9 (the formatting element is never the root <html>, so it always
  // has an element below it on the stack)
  const commonAncestor = state.open[feOpenIdx - 1];
  if (commonAncestor === undefined) return false;
  splitAround(state, formattingElement, furthest.value, commonAncestor);
  return true;
};

/** Close the formatting element `subject`, moving what is misnested out of it. */
export const adoptionAgency = (state: TreeState, subject: string): void => {
  // Step 1
  const cur = current(state);
  if (cur !== null && cur.name === subject && !state.afe.includes(cur)) {
    popOpen(state);
    return;
  }
  for (let outer = 0; outer < 8 && adoptionPass(state, subject); outer++);
};
