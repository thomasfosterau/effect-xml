import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { depthExceeded } from "../guard.ts";
import type { TreeState } from "./state.ts";
import { IMPLIED_END, IMPLIED_END_THOROUGH } from "./tags.ts";
import { type MElement, isEl } from "./workingTree.ts";

// `current` and `adjustedCurrent` stay `MElement | null`: they are read
// several times per token, and as `Option`s (an `Option.some` per read)
// `Html.parseDocument` measured about a tenth slower (`vp run bench`).
export const current = (state: TreeState): MElement | null => state.open.at(-1) ?? null;

/**
 * The adjusted current node: the context element when the fragment root is
 * alone on the stack, otherwise the current node.
 */
export const adjustedCurrent = (state: TreeState): MElement | null =>
  Option.isSome(state.context) && state.open.length === 1 ? state.context.value : current(state);

/** Whether a template is open (one template insertion mode per open <template>). */
export const templateOpen = (state: TreeState): boolean =>
  Arr.isReadonlyArrayNonEmpty(state.templateModes);

/** Push onto the stack of open elements, throwing {@link LimitExceeded} past `maxDepth`. */
export const pushOpen = (state: TreeState, el: MElement): void => {
  const over = depthExceeded(state.limits, state.open.length + 1, state.span);
  if (over !== null) throw over;
  pushStack(state, el);
};

/** Push onto the stack of open elements (no depth check; see {@link pushOpen}). */
export const pushStack = (state: TreeState, el: MElement): void => {
  state.stack.push(el);
  state.openNames.add(el.name, 1);
};

/** Pop the current node, if any. */
export const popOpen = (state: TreeState): void => {
  const el = state.stack.pop();
  if (el !== undefined) state.openNames.add(el.name, -1);
};

/** Pop the stack down to its first `n` entries. */
export const truncateOpen = (state: TreeState, n: number): void => {
  const stack = state.stack;
  for (let i = stack.length - 1, el = stack[i]; i >= n && el !== undefined; el = stack[--i]) {
    state.openNames.add(el.name, -1);
  }
  if (n < stack.length) stack.length = n < 0 ? 0 : n;
};

/** Remove the entry at `index`. */
export const removeOpen = (state: TreeState, index: number): void => {
  const el = state.stack[index];
  if (el === undefined) return;
  state.openNames.add(el.name, -1);
  state.stack.splice(index, 1);
};

/** Insert `el` at `index`, moving the entries from there up. */
export const insertOpen = (state: TreeState, index: number, el: MElement): void => {
  state.stack.splice(index, 0, el);
  state.openNames.add(el.name, 1);
};

/** Replace the entry at `index` with `el`. */
export const replaceOpen = (state: TreeState, index: number, el: MElement): void => {
  const old = state.stack[index];
  if (old === undefined) return;
  state.openNames.add(old.name, -1);
  state.stack[index] = el;
  state.openNames.add(el.name, 1);
};

/** Pop up to and including the topmost entry satisfying `predicate` (everything if none does). */
export const popOpenThrough = (state: TreeState, predicate: (el: MElement) => boolean): void => {
  const stack = state.stack;
  let i = stack.length - 1;
  for (let e = stack[i]; e !== undefined && !predicate(e); e = stack[i]) i--;
  truncateOpen(state, i);
};

/** Pop while the current node satisfies `predicate`. */
export const popOpenWhile = (state: TreeState, predicate: (el: MElement) => boolean): void => {
  const stack = state.stack;
  let n = stack.length;
  for (let e = stack[n - 1]; e !== undefined && predicate(e); e = stack[n - 1]) n--;
  truncateOpen(state, n);
};

export const popUntilIncluding = (state: TreeState, name: string): void => {
  popOpenThrough(state, (el) => el.name === name);
};

export const clearStackBackTo = (state: TreeState, context: number): void => {
  const open = state.open;
  let n = open.length;
  for (let el = open[n - 1]; el !== undefined && !isEl(context, el); el = open[n - 1]) n--;
  truncateOpen(state, n);
};

/** Whether an element in any of the categories `target` is in the given scope. */
export const inScope = (state: TreeState, target: number, scope: number): boolean => {
  const open = state.open;
  for (let i = open.length - 1, el = open[i]; el !== undefined; el = open[--i]) {
    if (isEl(target, el)) return true;
    if (isEl(scope, el)) return false;
  }
  return false;
};

export const hasInScope = (state: TreeState, name: string, scope: number): boolean => {
  if (!state.openNames.has(name)) return false;
  const open = state.open;
  for (let i = open.length - 1, el = open[i]; el !== undefined; el = open[--i]) {
    if (el.name === name) return true;
    if (isEl(scope, el)) return false;
  }
  return false;
};

export const generateImpliedEndTags = (state: TreeState, except?: string): void => {
  popImplied(state, IMPLIED_END, except ?? "");
};

export const generateImpliedEndTagsThoroughly = (state: TreeState): void => {
  popImplied(state, IMPLIED_END_THOROUGH, "");
};

/** Pop while the current node is in `implied` and is not named `except` (`""` for none). */
const popImplied = (state: TreeState, implied: number, except: string): void => {
  const open = state.open;
  let n = open.length;
  for (let el = open[n - 1]; el !== undefined; el = open[n - 1]) {
    if (el.name === except || !isEl(implied, el)) break;
    n--;
  }
  truncateOpen(state, n);
};

export const closeP = (state: TreeState): void => {
  generateImpliedEndTags(state, "p");
  popUntilIncluding(state, "p");
};
