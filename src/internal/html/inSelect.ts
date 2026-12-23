import { insertOptgroup, insertOption } from "./inBody.ts";
import { insertElement } from "./insert.ts";
import { current, hasInScope, popOpen, popUntilIncluding } from "./stack.ts";
import type { Attributes, Outcome, TreeState } from "./state.ts";
import { resetInsertionMode } from "./structure.ts";
import { DEFAULT_SCOPE, SELECT_TABLE_TAGS, TABLE_SCOPE, isTag } from "./tags.ts";

const hasSelectInScope = (state: TreeState): boolean => hasInScope(state, "select", DEFAULT_SCOPE);

/**
 * A nested <select> acts as </select>; an <input> / <textarea> closes the
 * select and is reprocessed. Ignored when no select is in scope.
 */
const leaveSelectFor = (state: TreeState, name: string): Outcome => {
  if (!hasSelectInScope(state)) return "done";
  popUntilIncluding(state, "select");
  resetInsertionMode(state);
  return name === "select" ? "done" : "reprocess";
};

export const inSelectStart = (state: TreeState, name: string, attrs: Attributes): Outcome => {
  if (name === "option") {
    insertOption(state, attrs);
    return "done";
  }
  if (name === "optgroup") {
    insertOptgroup(state, attrs);
    return "done";
  }
  if (name === "hr") {
    if (current(state)?.name === "option") popOpen(state);
    if (current(state)?.name === "optgroup") popOpen(state);
    insertElement(state, "hr", attrs);
    popOpen(state);
    return "done";
  }
  if (name === "select" || name === "input" || name === "textarea") {
    return leaveSelectFor(state, name);
  }
  // Other content is parsed with the in-body rules (it nests in the select).
  return "inBody";
};

export const inSelectInTableStart = (
  state: TreeState,
  name: string,
  attrs: Attributes,
): Outcome => {
  if (isTag(SELECT_TABLE_TAGS, name)) {
    popUntilIncluding(state, "select");
    resetInsertionMode(state);
    return "reprocess";
  }
  return inSelectStart(state, name, attrs);
};

export const inSelectEnd = (state: TreeState, name: string): Outcome => {
  if (name === "optgroup") {
    if (current(state)?.name === "option" && state.open.at(-2)?.name === "optgroup") {
      popOpen(state);
    }
    if (current(state)?.name === "optgroup") popOpen(state);
    return "done";
  }
  if (name === "option") {
    if (current(state)?.name === "option") popOpen(state);
    return "done";
  }
  if (name === "select") {
    if (hasSelectInScope(state)) {
      popUntilIncluding(state, "select");
      resetInsertionMode(state);
    }
    return "done";
  }
  return "inBody"; // other end tags use the in-body rules
};

export const inSelectInTableEnd = (state: TreeState, name: string): Outcome => {
  if (isTag(SELECT_TABLE_TAGS, name)) {
    if (hasInScope(state, name, TABLE_SCOPE)) {
      popUntilIncluding(state, "select");
      resetInsertionMode(state);
      return "reprocess";
    }
    return "done";
  }
  return inSelectEnd(state, name);
};
