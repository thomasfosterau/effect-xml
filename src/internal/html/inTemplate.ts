import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { clearFormattingToMarker } from "./formatting.ts";
import { insertInHead } from "./inHead.ts";
import { generateImpliedEndTagsThoroughly, popOpenThrough } from "./stack.ts";
import { type Attributes, MARKER, type Mode, type Outcome, type TreeState } from "./state.ts";
import { ensureHead, resetInsertionMode } from "./structure.ts";
import { isHtmlTemplate } from "./workingTree.ts";

/** The template insertion mode a start tag switches to in "in template". */
const templateModeForStart = (name: string): Mode => {
  if (
    name === "caption" ||
    name === "colgroup" ||
    name === "tbody" ||
    name === "tfoot" ||
    name === "thead"
  ) {
    return "inTable";
  }
  if (name === "col") return "inColumnGroup";
  if (name === "tr") return "inTableBody";
  if (name === "td" || name === "th") return "inRow";
  return "inBody";
};

/** A `<template>` start tag, in every insertion mode but the frameset ones. */
export const startTemplate = (state: TreeState, attrs: Attributes): void => {
  if (Option.isNone(state.bodyEl)) ensureHead(state);
  // After </head>, the template still belongs in <head>.
  insertInHead(state, "template", attrs, false);
  state.afe.push(MARKER);
  state.templateModes.push("inTemplate");
  state.mode = "inTemplate";
};

/** A start tag "in template": switches to the mode it needs and is reprocessed there. */
export const inTemplateStart = (state: TreeState, name: string): Outcome => {
  // Head-content tags (base/link/meta/script/style/title/...) are handled
  // earlier in onStart before dispatch, so they never reach here.
  const mode = templateModeForStart(name);
  state.templateModes.pop();
  state.templateModes.push(mode);
  state.mode = mode;
  return "reprocess";
};

/** A `</template>` end tag. */
export const endTemplate = (state: TreeState): void => {
  // Processed via the "in head" rules; targets the HTML <template> (a foreign
  // <svg template> is a different element).
  if (!Array.some(state.open, isHtmlTemplate)) return;
  generateImpliedEndTagsThoroughly(state);
  popOpenThrough(state, isHtmlTemplate);
  clearFormattingToMarker(state);
  state.templateModes.pop();
  resetInsertionMode(state);
};
