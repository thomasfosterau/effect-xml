import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { insert } from "./insert.ts";
import { pushOpen } from "./stack.ts";
import { type FormattingEntry, type TreeState, isFormattingElement, isMarker } from "./state.ts";
import { type MElement, mkElement, sameAttrs } from "./workingTree.ts";

/** Pop a stack up to and including its topmost entry satisfying `predicate` (emptying it if none does). */
const popThrough = <A>(stack: Array<A>, predicate: (entry: A) => boolean): void => {
  let difference = stack.length - 1;
  for (
    let stackEntry = stack[difference];
    stackEntry !== undefined && !predicate(stackEntry);
    stackEntry = stack[difference]
  )
    difference--;
  stack.length = difference < 0 ? 0 : difference;
};

export const pushFormatting = (state: TreeState, el: MElement): void => {
  // Noah's Ark clause: keep at most 3 equal entries since the last marker (a
  // fourth evicts the earliest of the three).
  // Walk back to the last marker counting equal entries; the third one met
  // is the earliest of the three.
  const afe = state.afe;
  let equal = 0;
  for (
    let index = afe.length - 1, afeEntry = afe[index];
    afeEntry !== undefined;
    afeEntry = afe[--index]
  ) {
    if (isMarker(afeEntry)) break;
    if (afeEntry.name === el.name && sameAttrs(afeEntry.attrs, el.attrs) && ++equal === 3) {
      afe.splice(index, 1);
      break;
    }
  }
  afe.push(el);
};

/** Whether an active formatting entry is a marker or an open element (where reconstruction stops). */
const isMarkerOrOpen = (state: TreeState, formattingEntry: FormattingEntry): boolean =>
  isMarker(formattingEntry) || state.open.includes(formattingEntry);

export const reconstructFormatting = (state: TreeState): void => {
  const afe = state.afe;
  const last = afe.at(-1);
  if (last === undefined || isMarkerOrOpen(state, last)) return;
  // Rewind to the entry after the last marker / open element, then advance,
  // replacing each entry with a clone inserted at the current node.
  let start = afe.length - 1;
  for (
    let afeEntry = afe[start - 1];
    afeEntry !== undefined && !isMarkerOrOpen(state, afeEntry);
    afeEntry = afe[start - 1]
  ) {
    start--;
  }
  for (let index = start, entry = afe[index]; entry !== undefined; entry = afe[++index]) {
    if (!isMarker(entry)) afe[index] = insertClone(state, entry);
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
    Array.findLast(
      state.afe,
      (formattingEntry) => isMarker(formattingEntry) || formattingEntry.name === name,
    ),
    isFormattingElement,
  );

export const removeFromAfe = (state: TreeState, el: MElement): void => {
  const found = state.afe.indexOf(el);
  if (found !== -1) state.afe.splice(found, 1);
};
