import * as Option from "effect/Option";
import { insertElement } from "./insert.ts";
import { popOpen, pushStack, removeOpen } from "./stack.ts";
import type { Attributes, TreeState } from "./state.ts";

/**
 * Insert a head element. After </head> the head element is pushed back on the
 * stack around the insertion and removed again; `popAfter` pops the inserted
 * (void) element immediately.
 */
export const insertInHead = (
  state: TreeState,
  name: string,
  attrs: Attributes,
  popAfter: boolean,
): void => {
  const head = Option.getOrNull(state.headEl);
  const reopenHead = state.mode === "afterHead" && head !== null && !state.open.includes(head);
  if (reopenHead) pushStack(state, head);
  insertElement(state, name, attrs);
  if (popAfter) popOpen(state);
  if (reopenHead) {
    const hi = state.open.indexOf(head);
    if (hi !== -1) removeOpen(state, hi);
  }
};
