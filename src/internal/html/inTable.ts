/**
 * The table insertion modes: in table, table body, row, cell, caption and
 * column group. A handler that changes the mode returns `reprocess` rather than
 * calling back into the dispatcher.
 */
import * as Option from "effect/Option";
import { clearFormattingToMarker } from "./formatting.ts";
import { inBodyStart, isHiddenInput } from "./inBody.ts";
import { insertElement } from "./insert.ts";
import {
  clearStackBackTo,
  current,
  generateImpliedEndTags,
  hasInScope,
  popOpen,
  popUntilIncluding,
  templateOpen,
} from "./stack.ts";
import { type Attributes, MARKER, type Outcome, type TreeState } from "./state.ts";
import { resetInsertionMode } from "./structure.ts";
import {
  STRAY_TABLE_TAGS,
  TABLE_BODY_CONTEXT,
  TABLE_CONTEXT,
  TABLE_ROW_CONTEXT,
  TABLE_SCOPE,
  isTag,
} from "./tags.ts";

const hasAnyTableSection = (state: TreeState): boolean =>
  hasInScope(state, "tbody", TABLE_SCOPE) ||
  hasInScope(state, "tfoot", TABLE_SCOPE) ||
  hasInScope(state, "thead", TABLE_SCOPE);

const closeCell = (state: TreeState): void => {
  const cell = hasInScope(state, "td", TABLE_SCOPE) ? "td" : "th";
  generateImpliedEndTags(state);
  popUntilIncluding(state, cell);
  clearFormattingToMarker(state);
  state.mode = "inRow";
};

/** Process a start tag with the in-body rules but foster-parented (the "anything else in table" case). */
const fosterInBody = (state: TreeState, name: string, attrs: Attributes): void => {
  state.foster = true;
  inBodyStart(state, name, attrs);
  state.foster = false;
};

/** The table-structure start tags in "in table" (caption, colgroup, col, row groups, rows, cells); false for anything else. */
const tableStructureStart = (state: TreeState, name: string, attrs: Attributes): boolean => {
  if (name === "caption") {
    clearStackBackTo(state, TABLE_CONTEXT);
    state.afe.push(MARKER);
    insertElement(state, "caption", attrs);
    state.mode = "inCaption";
    return true;
  }
  if (name === "colgroup") {
    clearStackBackTo(state, TABLE_CONTEXT);
    insertElement(state, "colgroup", attrs);
    state.mode = "inColumnGroup";
    return true;
  }
  if (name === "col") {
    clearStackBackTo(state, TABLE_CONTEXT);
    insertElement(state, "colgroup", []);
    state.mode = "inColumnGroup";
    insertElement(state, "col", attrs);
    popOpen(state);
    return true;
  }
  if (name === "tbody" || name === "tfoot" || name === "thead") {
    clearStackBackTo(state, TABLE_CONTEXT);
    insertElement(state, name, attrs);
    state.mode = "inTableBody";
    return true;
  }
  if (name === "td" || name === "th" || name === "tr") {
    clearStackBackTo(state, TABLE_CONTEXT);
    insertElement(state, "tbody", []);
    state.mode = "inTableBody";
    inTableBodyStart(state, name, attrs);
    return true;
  }
  return false;
};

export const inTableStart = (state: TreeState, name: string, attrs: Attributes): Outcome => {
  if (tableStructureStart(state, name, attrs)) return "done";
  if (name === "table") {
    // Nested <table>: act as if </table> then reprocess.
    if (hasInScope(state, "table", TABLE_SCOPE)) {
      popUntilIncluding(state, "table");
      resetInsertionMode(state);
      return "reprocess";
    }
    return "done";
  }
  if (name === "style" || name === "script") {
    insertElement(state, name, attrs);
    return "done";
  }
  if (name === "form") {
    // In table: insert the form, set the pointer, and pop it immediately.
    if (Option.isSome(state.formEl) || templateOpen(state)) return "done";
    state.formEl = Option.some(insertElement(state, "form", attrs));
    popOpen(state);
    return "done";
  }
  // <input type=hidden> is inserted into the table; others foster out.
  if (name === "input" && isHiddenInput(attrs)) {
    insertElement(state, "input", attrs);
    popOpen(state);
    return "done";
  }
  fosterInBody(state, name, attrs);
  return "done";
};

export const inTableBodyStart = (state: TreeState, name: string, attrs: Attributes): Outcome => {
  if (name === "tr") {
    clearStackBackTo(state, TABLE_BODY_CONTEXT);
    insertElement(state, "tr", attrs);
    state.mode = "inRow";
    return "done";
  }
  if (name === "td" || name === "th") {
    clearStackBackTo(state, TABLE_BODY_CONTEXT);
    insertElement(state, "tr", []);
    state.mode = "inRow";
    return inRowStart(state, name, attrs);
  }
  if (
    name === "caption" ||
    name === "col" ||
    name === "colgroup" ||
    name === "tbody" ||
    name === "tfoot" ||
    name === "thead"
  ) {
    if (hasAnyTableSection(state)) {
      clearStackBackTo(state, TABLE_BODY_CONTEXT);
      popOpen(state);
      state.mode = "inTable";
      return "reprocess";
    }
    return "done";
  }
  return inTableStart(state, name, attrs);
};

export const inRowStart = (state: TreeState, name: string, attrs: Attributes): Outcome => {
  if (name === "td" || name === "th") {
    clearStackBackTo(state, TABLE_ROW_CONTEXT);
    insertElement(state, name, attrs);
    state.mode = "inCell";
    state.afe.push(MARKER);
    return "done";
  }
  if (
    name === "caption" ||
    name === "col" ||
    name === "colgroup" ||
    name === "tbody" ||
    name === "tfoot" ||
    name === "thead" ||
    name === "tr"
  ) {
    if (hasInScope(state, "tr", TABLE_SCOPE)) {
      clearStackBackTo(state, TABLE_ROW_CONTEXT);
      popOpen(state);
      state.mode = "inTableBody";
      return "reprocess";
    }
    return "done";
  }
  return inTableStart(state, name, attrs);
};

export const inCellStart = (state: TreeState, name: string): Outcome => {
  if (isTag(STRAY_TABLE_TAGS, name)) {
    if (hasInScope(state, "td", TABLE_SCOPE) || hasInScope(state, "th", TABLE_SCOPE)) {
      closeCell(state);
      return "reprocess";
    }
    return "done";
  }
  return "inBody";
};

export const inCaptionStart = (state: TreeState, name: string): Outcome => {
  if (isTag(STRAY_TABLE_TAGS, name) || name === "table") {
    if (hasInScope(state, "caption", TABLE_SCOPE)) {
      generateImpliedEndTags(state);
      popUntilIncluding(state, "caption");
      clearFormattingToMarker(state);
      state.mode = "inTable";
      return "reprocess";
    }
    return "done";
  }
  return "inBody";
};

export const inColumnGroupStart = (state: TreeState, name: string, attrs: Attributes): Outcome => {
  if (name === "col") {
    insertElement(state, "col", attrs);
    popOpen(state);
    return "done";
  }
  if (current(state)?.name === "colgroup") {
    popOpen(state);
    state.mode = "inTable";
    return "reprocess";
  }
  return "done";
};

export const inTableEnd = (state: TreeState, name: string): Outcome => {
  if (name === "table") {
    if (hasInScope(state, "table", TABLE_SCOPE)) {
      popUntilIncluding(state, "table");
      resetInsertionMode(state);
    }
    return "done";
  }
  // body/caption/col/colgroup/html/tbody/td/tfoot/th/thead/tr: ignored here.
  const ignored =
    name === "body" ||
    name === "caption" ||
    name === "col" ||
    name === "colgroup" ||
    name === "html" ||
    isTag(STRAY_TABLE_TAGS, name);
  return ignored ? "done" : "inBody";
};

export const inTableBodyEnd = (state: TreeState, name: string): Outcome => {
  if (name === "tbody" || name === "tfoot" || name === "thead") {
    if (hasInScope(state, name, TABLE_SCOPE)) {
      clearStackBackTo(state, TABLE_BODY_CONTEXT);
      popOpen(state);
      state.mode = "inTable";
    }
    return "done";
  }
  if (name === "table") {
    if (hasAnyTableSection(state)) {
      clearStackBackTo(state, TABLE_BODY_CONTEXT);
      popOpen(state);
      state.mode = "inTable";
      return "reprocess";
    }
    return "done";
  }
  if (
    name === "body" ||
    name === "caption" ||
    name === "col" ||
    name === "colgroup" ||
    name === "html" ||
    name === "td" ||
    name === "th" ||
    name === "tr"
  ) {
    return "done";
  }
  return inTableEnd(state, name);
};

export const inRowEnd = (state: TreeState, name: string): Outcome => {
  if (name === "tr") {
    if (hasInScope(state, "tr", TABLE_SCOPE)) {
      clearStackBackTo(state, TABLE_ROW_CONTEXT);
      popOpen(state);
      state.mode = "inTableBody";
    }
    return "done";
  }
  if (name === "table") {
    if (hasInScope(state, "tr", TABLE_SCOPE)) {
      clearStackBackTo(state, TABLE_ROW_CONTEXT);
      popOpen(state);
      state.mode = "inTableBody";
      return "reprocess";
    }
    return "done";
  }
  if (name === "tbody" || name === "tfoot" || name === "thead") {
    if (hasInScope(state, name, TABLE_SCOPE)) {
      if (hasInScope(state, "tr", TABLE_SCOPE)) {
        clearStackBackTo(state, TABLE_ROW_CONTEXT);
        popOpen(state);
        state.mode = "inTableBody";
      }
      return "reprocess";
    }
    return "done";
  }
  if (
    name === "body" ||
    name === "caption" ||
    name === "col" ||
    name === "colgroup" ||
    name === "html" ||
    name === "td" ||
    name === "th"
  ) {
    return "done";
  }
  return inTableEnd(state, name);
};

export const inCellEnd = (state: TreeState, name: string): Outcome => {
  if (name === "td" || name === "th") {
    if (hasInScope(state, name, TABLE_SCOPE)) {
      generateImpliedEndTags(state);
      popUntilIncluding(state, name);
      clearFormattingToMarker(state);
      state.mode = "inRow";
    }
    return "done";
  }
  if (
    name === "table" ||
    name === "tbody" ||
    name === "tfoot" ||
    name === "thead" ||
    name === "tr"
  ) {
    if (hasInScope(state, name, TABLE_SCOPE)) {
      closeCell(state);
      return "reprocess";
    }
    return "done";
  }
  if (
    name === "body" ||
    name === "caption" ||
    name === "col" ||
    name === "colgroup" ||
    name === "html"
  ) {
    return "done";
  }
  return "inBody"; // anything else uses the in-body rules
};

export const inCaptionEnd = (state: TreeState, name: string): Outcome => {
  if (name === "caption" || name === "table") {
    if (hasInScope(state, "caption", TABLE_SCOPE)) {
      generateImpliedEndTags(state);
      popUntilIncluding(state, "caption");
      clearFormattingToMarker(state);
      state.mode = "inTable";
      if (name === "table") return "reprocess";
    }
    return "done";
  }
  if (
    name === "body" ||
    name === "col" ||
    name === "colgroup" ||
    name === "html" ||
    isTag(STRAY_TABLE_TAGS, name)
  ) {
    return "done";
  }
  return "inBody"; // anything else uses the in-body rules
};

export const inColumnGroupEnd = (state: TreeState, name: string): Outcome => {
  if (name === "colgroup") {
    if (current(state)?.name === "colgroup") {
      popOpen(state);
      state.mode = "inTable";
    }
    return "done";
  }
  if (name === "col") return "done";
  if (current(state)?.name === "colgroup") {
    popOpen(state);
    state.mode = "inTable";
    return "reprocess";
  }
  return "done";
};
