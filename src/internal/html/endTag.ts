import * as Option from "effect/Option";
import { inBodyEnd } from "./inBody.ts";
import { endFrameset } from "./inFrameset.ts";
import { inSelectEnd, inSelectInTableEnd } from "./inSelect.ts";
import {
  inCaptionEnd,
  inCellEnd,
  inColumnGroupEnd,
  inRowEnd,
  inTableBodyEnd,
  inTableEnd,
} from "./inTable.ts";
import { endTemplate } from "./inTemplate.ts";
import { current, popOpen } from "./stack.ts";
import { onStart } from "./startTag.ts";
import {
  type Mode,
  type Outcome,
  type TreeState,
  isFosteringMode,
  isFramesetMode,
} from "./state.ts";
import { ensureBody, ensureHead, isRawTextName, leaveHeadNoscript } from "./structure.ts";

/** A mode of the table insertion modes, which ignore `</html>` and `</body>` themselves. */
const isTableMode = (mode: Mode): boolean =>
  isFosteringMode(mode) || mode === "inCell" || mode === "inCaption" || mode === "inColumnGroup";

/** A `</html>` end tag outside a table: cascades through head/body creation. */
const endHtml = (state: TreeState): void => {
  if (state.mode === "afterFrameset" || state.mode === "afterAfterFrameset") {
    state.mode = "afterAfterFrameset";
    return;
  }
  ensureBody(state);
  state.mode = "afterAfterBody";
};

/** A `</body>` end tag outside a table. */
const endBody = (state: TreeState): void => {
  if (state.mode === "inFrameset" || state.mode === "afterFrameset") return;
  ensureBody(state);
  state.mode = "afterBody";
};

/** A `</head>` end tag: ensures a head, pops it, and moves to "after head". */
const endHead = (state: TreeState): void => {
  if (Option.isSome(state.bodyEl)) return; // ignored once in the body
  ensureHead(state);
  if (current(state)?.name === "head") popOpen(state);
  state.mode = "afterHead";
};

/** The document-structure end tags; false for any other tag, or where the mode decides. */
const endStructural = (state: TreeState, name: string): boolean => {
  if (name === "html" && !isTableMode(state.mode)) {
    endHtml(state);
    return true;
  }
  if (name === "body" && !isTableMode(state.mode)) {
    endBody(state);
    return true;
  }
  if (isFramesetMode(state.mode)) {
    // In frameset modes all other end tags are ignored.
    if (name === "frameset" && state.mode === "inFrameset") endFrameset(state);
    return true;
  }
  if (name === "br") {
    // A </br> end tag is treated as a <br> start tag.
    onStart(state, "br", []);
    return true;
  }
  if (name === "head") {
    endHead(state);
    return true;
  }
  return false;
};

/** The current insertion mode's handling of an end tag. */
const endInMode = (state: TreeState, name: string): Outcome => {
  switch (state.mode) {
    case "inTable":
      return inTableEnd(state, name);
    case "inTableBody":
      return inTableBodyEnd(state, name);
    case "inRow":
      return inRowEnd(state, name);
    case "inCell":
      return inCellEnd(state, name);
    case "inCaption":
      return inCaptionEnd(state, name);
    case "inColumnGroup":
      return inColumnGroupEnd(state, name);
    case "inSelect":
      return inSelectEnd(state, name);
    case "inSelectInTable":
      return inSelectInTableEnd(state, name);
    case "inTemplate":
      // Only </template> (handled before the mode) is meaningful; ignore other end tags.
      return "done";
    default:
      return "inBody";
  }
};

const endTag = (state: TreeState, name: string): Outcome => {
  // A matching raw-text/rcdata element (e.g. </noframes>) is always popped,
  // even in frameset modes where other end tags are ignored.
  if (isRawTextName(state, name) && current(state)?.name === name) {
    popOpen(state);
    return "done";
  }
  if (name === "template") {
    endTemplate(state);
    return "done";
  }
  if (state.mode === "inHeadNoscript") {
    // </noscript> returns to "in head", as does </br>, which is then
    // processed there; others are ignored.
    if (name !== "noscript" && name !== "br") return "done";
    leaveHeadNoscript(state);
    if (name === "noscript") return "done";
  }
  return endStructural(state, name) ? "done" : endInMode(state, name);
};

/** Process an end tag by the HTML rules. */
export const onEnd = (state: TreeState, name: string): void => {
  state.ignoreLeadingNewline = false;
  let outcome = endTag(state, name);
  while (outcome === "reprocess") outcome = endTag(state, name);
  if (outcome === "inBody") inBodyEnd(state, name);
};
