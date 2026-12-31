import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { HTML_NS } from "../../Html/Namespaces.ts";
import { insertElement } from "./insert.ts";
import { current, popOpen } from "./stack.ts";
import type { Attributes, Mode, TreeState } from "./state.ts";
import { RAW_TEXT, RCDATA, isTag } from "./tags.ts";
import type { MElement } from "./workingTree.ts";

/** Insertion modes keyed by tag name. */
interface ModeByTag {
  readonly [tag: string]: Mode;
}

/**
 * The fixed steps of "reset the insertion mode appropriately": the mode an
 * open element of this name selects (td / th / head only when not the last
 * node of the stack).
 */
const RESET_MODES: ModeByTag = {
  td: "inCell",
  th: "inCell",
  tr: "inRow",
  tbody: "inTableBody",
  tfoot: "inTableBody",
  thead: "inTableBody",
  caption: "inCaption",
  colgroup: "inColumnGroup",
  table: "inTable",
  head: "inHead",
  body: "inBody",
};

export const resetInsertionMode = (state: TreeState): void => {
  state.mode = Option.getOrElse(
    Array.findLast(state.open, (el, index) => resetModeAt(state, el, index)),
    (): Mode => "inBody",
  );
};

/**
 * The reset walk's step at stack entry `index`. In the fragment case the
 * walk reaches the context element in place of the root (which is last):
 * a foreign context selects nothing, a `frameset` one "in frameset".
 */
const resetModeAt = (state: TreeState, el: MElement, index: number): Option.Option<Mode> => {
  const context = index === 0 ? state.context : Option.none();
  if (Option.isNone(context)) return resetModeFor(state, el.name, index);
  if (context.value.ns !== HTML_NS) return Option.none();
  if (context.value.name === "frameset") return Option.some("inFrameset");
  return resetModeFor(state, context.value.name, index);
};

/** The mode the "reset the insertion mode" walk selects at stack entry `index`, if any. */
// (`RESET_MODES` holds the fixed name → mode steps of the reset algorithm.)
const resetModeFor = (state: TreeState, name: string, index: number): Option.Option<Mode> => {
  const last = index === 0;
  if (name === "select") {
    // In a table (with no template in between), the select is "in select in table".
    const ancestor = Array.findLast(
      Array.take(state.open, index),
      (el) => el.name === "template" || el.name === "table",
    );
    return Option.some(
      Option.exists(ancestor, (el) => el.name === "table") ? "inSelectInTable" : "inSelect",
    );
  }
  if ((name === "td" || name === "th" || name === "head") && last) return Option.none();
  if (name === "template") return Option.some(state.templateModes.at(-1) ?? "inBody");
  if (name === "html") return Option.some(Option.isSome(state.headEl) ? "afterHead" : "beforeHead");
  return Option.fromNullishOr(RESET_MODES[name]);
};

/** Whether `el` is the fragment root standing in for the body. */
export const isFragmentBody = (state: TreeState, el: MElement): boolean =>
  Option.isSome(state.context) &&
  Option.getOrNull(state.htmlEl) === el &&
  Option.getOrNull(state.bodyEl) === el;

/** Whether an element of this name holds raw text (or rcdata) content. */
export const isRawTextName = (state: TreeState, name: string): boolean =>
  isTag(RAW_TEXT | RCDATA, name) || (state.scripting && name === "noscript");

export const ensureHtml = (state: TreeState): void => {
  if (Option.isNone(state.htmlEl)) {
    state.htmlEl = Option.some(insertElement(state, "html", []));
    state.mode = "beforeHead";
  }
};

export const ensureHead = (state: TreeState, attrs: Attributes = []): void => {
  ensureHtml(state);
  if (Option.isNone(state.headEl)) {
    state.headEl = Option.some(insertElement(state, "head", attrs));
    state.mode = "inHead";
  }
};

export const ensureBody = (state: TreeState): void => {
  // (A fragment root standing in for the body is already in place.)
  if (Option.isSome(state.bodyEl)) return;
  ensureHtml(state);
  if (Option.isNone(state.headEl)) ensureHead(state);
  if (Option.isNone(state.bodyEl)) {
    // Pop head if still open.
    if (current(state)?.name === "head") popOpen(state);
    state.bodyEl = Option.some(insertElement(state, "body", []));
    state.mode = "inBody";
  }
};

/** Pop the `<noscript>` of "in head noscript", back to "in head". */
export const leaveHeadNoscript = (state: TreeState): void => {
  popOpen(state);
  state.mode = "inHead";
};
