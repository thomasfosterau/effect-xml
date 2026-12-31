import * as Option from "effect/Option";
import * as String from "effect/String";
import * as Nodes from "../nodes.ts";
import { reconstructFormatting } from "./formatting.ts";
import { insert, insertText } from "./insert.ts";
import { current, popOpen } from "./stack.ts";
import { type TreeState, isFosteringMode, isFramesetMode } from "./state.ts";
import { ensureBody, isFragmentBody, isRawTextName, leaveHeadNoscript } from "./structure.ts";
import { appendChild } from "./workingTree.ts";

/**
 * Character data. A single newline immediately after
 * <pre>/<listing>/<textarea> is dropped first (and nothing is left to do
 * when that empties it).
 */
export const onText = (state: TreeState, input: string): void => {
  if (!state.ignoreLeadingNewline) {
    onCharacters(state, input);
    return;
  }
  state.ignoreLeadingNewline = false;
  const rest = input.startsWith("\n") ? input.slice(1) : input;
  if (String.isNonEmpty(rest)) onCharacters(state, rest);
};

const onCharacters = (state: TreeState, data: string): void => {
  // Text whose current node is a raw-text/rcdata element (script, style,
  // title, textarea, noframes, …) is that element's content regardless of mode.
  const open = current(state);
  if (open !== null && isRawTextName(state, open.name)) {
    insertText(state, data);
    return;
  }

  // Non-whitespace character data makes the document no longer frameset-ok.
  if (/[^\t\n\f\r ]/.test(data)) state.framesetOk = false;

  // Frameset modes keep only whitespace characters.
  if (isFramesetMode(state.mode)) {
    const ws = data.replace(/[^\t\n\f\r ]/g, "");
    if (String.isNonEmpty(ws)) insertText(state, ws);
    return;
  }

  // After </body>/</html>, non-whitespace content switches back to "in body".
  if (
    (state.mode === "afterBody" || state.mode === "afterAfterBody") &&
    /[^\t\n\f\r ]/.test(data)
  ) {
    state.mode = "inBody";
  }

  if (state.mode === "inHeadNoscript" && keptInNoscript(state, data)) return;
  throughSpine(state, data);
};

/**
 * In head noscript: whitespace stays (true); anything else pops noscript and
 * is reprocessed in "in head" (false).
 */
const keptInNoscript = (state: TreeState, data: string): boolean => {
  if (/[^\t\n\f\r ]/.test(data)) {
    leaveHeadNoscript(state);
    return false;
  }
  insertText(state, data);
  return true;
};

/**
 * Text inside an open content element (e.g. <title>, <p>, <b>) belongs there
 * regardless of insertion mode. Only text directly in the structural spine
 * (document / <html> / <head>) drives the section transitions: its leading
 * whitespace is placed (or dropped) here and the rest opens the body. What
 * is left goes on as flow content.
 */
const throughSpine = (state: TreeState, data: string): void => {
  const cur = current(state);
  if (
    cur !== null &&
    ((cur.name !== "html" && cur.name !== "head") || isFragmentBody(state, cur))
  ) {
    onFlowText(state, data);
    return;
  }
  const inHead = cur !== null && cur.name === "head";
  if (/^[\t\n\f\r ]*$/.test(data)) {
    placeSpineWhitespace(state, data, inHead);
    return;
  }
  // Peel leading whitespace: kept in <head>/<html> around the head, dropped
  // before the head; the rest opens the body.
  const lead = /^[\t\n\f\r ]+/.exec(data);
  const keepLead = inHead || state.mode === "afterHead";
  if (lead && keepLead) insert(state, Nodes.htmlText(lead[0]));
  ensureBody(state);
  onFlowText(state, lead ? data.slice(lead[0].length) : data);
};

/** Whitespace-only text in the spine; leading inter-section whitespace is dropped. */
const placeSpineWhitespace = (state: TreeState, data: string, inHead: boolean): void => {
  if (inHead || state.mode === "afterHead") {
    // In <head>, or inter-section whitespace after </head> (kept in <html>).
    insert(state, Nodes.htmlText(data));
  } else if (
    Option.isSome(state.bodyEl) &&
    (state.mode === "afterBody" || state.mode === "afterAfterBody")
  ) {
    appendChild(state.bodyEl.value, Nodes.htmlText(data));
  }
};

/** Character data in flow content, by insertion mode. */
const onFlowText = (state: TreeState, data: string): void => {
  // In column group: whitespace stays; anything else closes the colgroup and
  // is reprocessed (or is ignored when there is no colgroup, e.g. in template).
  if (state.mode === "inColumnGroup") {
    const rest = data.replace(/^[\t\n\f\r ]+/, "");
    const ws = data.slice(0, data.length - rest.length);
    if (String.isNonEmpty(ws)) insertText(state, ws);
    if (String.isEmpty(rest)) return;
    if (current(state)?.name === "colgroup") {
      popOpen(state);
      state.mode = "inTable";
      onText(state, rest);
    }
    return;
  }
  // Select content uses the in-body rules, so reconstruct formatting too.
  if (state.mode === "inSelect" || state.mode === "inSelectInTable") {
    reconstructFormatting(state);
    insertText(state, data);
    return;
  }
  // In table modes, only non-whitespace character data is foster-parented out
  // of the table; whitespace-only runs stay inside it, without reconstructing
  // or fostering. Foster parenting is enabled around the formatting
  // reconstruction too, so cloned formatting elements are relocated before
  // the table rather than left inside it.
  if (isFosteringMode(state.mode)) {
    if (/[^\t\n\f\r ]/.test(data)) {
      state.foster = true;
      reconstructFormatting(state);
      insertText(state, data);
      state.foster = false;
    } else {
      insertText(state, data);
    }
    return;
  }
  reconstructFormatting(state);
  insertText(state, data);
};
