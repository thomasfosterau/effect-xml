import * as Option from "effect/Option";
import { inBodyStart } from "./inBody.ts";
import { inFramesetStart, startFrameset } from "./inFrameset.ts";
import { insertInHead } from "./inHead.ts";
import { inSelectInTableStart, inSelectStart } from "./inSelect.ts";
import {
  inCaptionStart,
  inCellStart,
  inColumnGroupStart,
  inRowStart,
  inTableBodyStart,
  inTableStart,
} from "./inTable.ts";
import { inTemplateStart, startTemplate } from "./inTemplate.ts";
import { insertElement } from "./insert.ts";
import { templateOpen } from "./stack.ts";
import {
  type Attributes,
  type Outcome,
  type TreeState,
  isFosteringMode,
  isFramesetMode,
} from "./state.ts";
import { ensureBody, ensureHead, ensureHtml, leaveHeadNoscript } from "./structure.ts";
import { HEAD_CONTENT, VOID, isTag } from "./tags.ts";
import { mergeAttrs } from "./workingTree.ts";

/** The start tags handled alike in (nearly) every insertion mode; false for any other tag. */
const startAnywhere = (state: TreeState, name: string, attrs: Attributes): boolean => {
  switch (name) {
    case "html":
      ensureHtml(state);
      // With a template open the attributes are ignored; otherwise merge.
      if (Option.isSome(state.htmlEl) && !templateOpen(state)) {
        mergeAttrs(state.htmlEl.value, attrs);
      }
      return true;
    case "head":
      // Only before the body exists can a <head> open one; in the body it is
      // a stray tag the "in body" rules ignore.
      if (Option.isSome(state.bodyEl)) return false;
      ensureHead(state, attrs);
      return true;
    case "body":
      startBody(state, attrs);
      return true;
    case "template":
      // Not allowed in frameset modes (there it is ignored by the mode).
      if (isFramesetMode(state.mode)) return false;
      startTemplate(state, attrs);
      return true;
    case "frameset":
      startFrameset(state, attrs);
      return true;
    case "noscript":
      return startNoscript(state, attrs);
    default:
      return startHeadContent(state, name, attrs);
  }
};

const startBody = (state: TreeState, attrs: Attributes): void => {
  // Inside an open template a stray <body> start tag is ignored.
  if (templateOpen(state)) return;
  ensureBody(state);
  if (Option.isSome(state.bodyEl)) mergeAttrs(state.bodyEl.value, attrs);
  // An explicit <body> tag makes the document no longer frameset-ok.
  state.framesetOk = false;
};

/** In head (scripting disabled), `<noscript>` opens "in head noscript"; in the body it is a generic element (false). */
const startNoscript = (state: TreeState, attrs: Attributes): boolean => {
  if (Option.isNone(state.bodyEl) && state.mode !== "afterHead") ensureHead(state);
  if (state.mode !== "inHead") return false;
  // With scripting enabled it is a raw text element instead.
  insertElement(state, "noscript", attrs);
  if (!state.scripting) state.mode = "inHeadNoscript";
  return true;
};

/** Head content (`<title>`, `<meta>`, `<script>`, …), which goes by the "in head" rules; false for any other tag. */
const startHeadContent = (state: TreeState, name: string, attrs: Attributes): boolean => {
  if (!isTag(HEAD_CONTENT, name)) return false;
  // In table modes only script/style/template use in-head rules; other
  // metadata tags are foster-parented out of the table.
  if (isFosteringMode(state.mode) && name !== "script" && name !== "style") return false;
  // If we're still before/around the head, route it there.
  if (Option.isNone(state.bodyEl)) ensureHead(state);
  // After </head>, a stray head element is processed in <head> (which is
  // pushed back on, then removed); void ones are popped immediately. For
  // title/style/script/noframes the tokenizer already delivered text + end
  // tag (raw/rcdata), so nothing special to do here.
  const isVoidHead =
    isTag(VOID, name) ||
    name === "meta" ||
    name === "link" ||
    name === "base" ||
    name === "basefont" ||
    name === "bgsound";
  insertInHead(state, name, attrs, isVoidHead);
  return true;
};

/** The current insertion mode's handling of a start tag. */
const startInMode = (state: TreeState, name: string, attrs: Attributes): Outcome => {
  switch (state.mode) {
    case "inTable":
      return inTableStart(state, name, attrs);
    case "inTableBody":
      return inTableBodyStart(state, name, attrs);
    case "inRow":
      return inRowStart(state, name, attrs);
    case "inCell":
      return inCellStart(state, name);
    case "inCaption":
      return inCaptionStart(state, name);
    case "inColumnGroup":
      return inColumnGroupStart(state, name, attrs);
    case "inSelect":
      return inSelectStart(state, name, attrs);
    case "inSelectInTable":
      return inSelectInTableStart(state, name, attrs);
    case "inTemplate":
      return inTemplateStart(state, name);
    case "inFrameset":
      inFramesetStart(state, name, attrs);
      return "done";
    case "afterFrameset":
    case "afterAfterFrameset":
      // html and noframes are handled earlier in onStart; everything else is ignored.
      return "done";
    default:
      return "inBody";
  }
};

/** Process a start tag by the HTML rules. */
export const onStart = (state: TreeState, name: string, attrs: Attributes): void => {
  // The "ignore next newline" flag only applies to the immediately following
  // character token; any tag clears it (it is re-armed for pre/listing).
  state.ignoreLeadingNewline = false;
  if (startAnywhere(state, name, attrs)) return;
  if (state.mode === "inHeadNoscript") {
    if (name === "noscript") return;
    // Anything else pops the noscript and is reprocessed in "in head".
    leaveHeadNoscript(state);
  }
  // Everything else implies we have a body, except in a frameset document, or
  // inside an open <template>: its content lands in the template's contents.
  if (!isFramesetMode(state.mode)) {
    if (templateOpen(state)) ensureHtml(state);
    else ensureBody(state);
  }
  let outcome = startInMode(state, name, attrs);
  while (outcome === "reprocess") outcome = startInMode(state, name, attrs);
  if (outcome === "inBody") inBodyStart(state, name, attrs);
};
