import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { insert } from "./insert.ts";
import { pushOpen } from "./stack.ts";
import { type FormattingEntry, type TreeState, isFormattingElement, isMarker } from "./state.ts";
import { type MElement, mkElement, sameAttrs } from "./workingTree.ts";

/** Pop a stack up to and including its topmost entry satisfying `predicate` (emptying it if none does). */
const popThrough = <A>(stack: Array<A>, predicate: (entry: A) => boolean): void => {
  let i = stack.length - 1;
  for (let e = stack[i]; e !== undefined && !predicate(e); e = stack[i]) i--;
  stack.length = i < 0 ? 0 : i;
};

export const pushFormatting = (state: TreeState, el: MElement): void => {
  // Noah's Ark clause: keep at most 3 equal entries since the last marker (a
  // fourth evicts the earliest of the three).
  // Walk back to the last marker counting equal entries; the third one met
  // is the earliest of the three.
  const afe = state.afe;
  let equal = 0;
  for (let i = afe.length - 1, e = afe[i]; e !== undefined; e = afe[--i]) {
    if (isMarker(e)) break;
    if (e.name === el.name && sameAttrs(e.attrs, el.attrs) && ++equal === 3) {
      afe.splice(i, 1);
      break;
    }
  }
  afe.push(el);
};

/** Whether an active formatting entry is a marker or an open element (where reconstruction stops). */
const isMarkerOrOpen = (state: TreeState, e: FormattingEntry): boolean =>
  isMarker(e) || state.open.includes(e);

export const reconstructFormatting = (state: TreeState): void => {
  const afe = state.afe;
  const last = afe.at(-1);
  if (last === undefined || isMarkerOrOpen(state, last)) return;
  // Rewind to the entry after the last marker / open element, then advance,
  // replacing each entry with a clone inserted at the current node.
  let start = afe.length - 1;
  for (let e = afe[start - 1]; e !== undefined && !isMarkerOrOpen(state, e); e = afe[start - 1]) {
    start--;
  }
  for (let i = start, entry = afe[i]; entry !== undefined; entry = afe[++i]) {
    if (!isMarker(entry)) afe[i] = insertClone(state, entry);
  }
};

/** Insert (and push) a fresh HTML element with a copy of `el`'s name and attributes. */
const insertClone = (state: TreeState, el: MElement): MElement => {
  const clone = mkElement(el.name, el.attrs.slice());
  insert(state, clone);
  pushOpen(state, clone);
  return clone;
};

export const clearFormattingToMarker = (state: TreeState): void => {
  popThrough(state.afe, isMarker);
};

/** The last active formatting element with this name after the last marker. */
export const lastFormatting = (state: TreeState, name: string): Option.Option<MElement> =>
  Option.filter(
    Arr.findLast(state.afe, (e) => isMarker(e) || e.name === name),
    isFormattingElement,
  );

export const removeFromAfe = (state: TreeState, el: MElement): void => {
  const i = state.afe.indexOf(el);
  if (i !== -1) state.afe.splice(i, 1);
};
