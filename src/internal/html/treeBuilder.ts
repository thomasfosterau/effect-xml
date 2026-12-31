import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as String from "effect/String";
import { HTML_NS } from "../../Html/Namespaces.ts";
import { type HtmlDocument, type HtmlNode, isHtmlElement } from "../../Html/Node.ts";
import type { Limits } from "../../Limits.ts";
import type { SaxEvent } from "../../Sax.ts";
import type { LexEvent } from "../lexer.ts";
import * as Nodes from "../nodes.ts";
import { documentModeOf, identifier } from "./doctype.ts";
import { onEnd } from "./endTag.ts";
import { foreignEnd, foreignStart, foreignText, usesForeignRules } from "./foreignContent.ts";
import { freeze } from "./freeze.ts";
import { insert, insertText } from "./insert.ts";
import { populateSelectedContent } from "./selectedContent.ts";
import { adjustedCurrent, popOpenThrough, popOpenWhile, pushStack } from "./stack.ts";
import { onStart } from "./startTag.ts";
import { type TreeState, isFramesetMode, initialState } from "./state.ts";
import {
  ensureBody,
  ensureHead,
  ensureHtml,
  isRawTextName,
  resetInsertionMode,
} from "./structure.ts";
import { onText } from "./text.ts";
import { type MElement, appendChild, isHtmlTemplate, mkElement } from "./workingTree.ts";

/**
 * What the tree builder consumes: SAX events from a stream, or, in the
 * lockstep drive, the lexer's own events (the same fields, without building a
 * SAX event per token).
 */
export type TreeEvent = SaxEvent | LexEvent;

/**
 * The fragment case's set-up (WHATWG "parsing HTML fragments", steps 5–11):
 * a root `html` element alone on the stack, a template insertion mode when
 * the context is a template, and the insertion mode reset from the context.
 * The document is in no-quirks mode. Unless the reset selects "before head"
 * (an `html` context), the root stands in for the body, so nothing
 * synthesizes `<head>` / `<body>` around the fragment.
 */
const startFragment = (state: TreeState, context: MElement): void => {
  const root = mkElement("html", []);
  state.topLevel.push(root);
  pushStack(state, root);
  state.htmlEl = Option.some(root);
  state.documentMode = "no-quirks";
  if (isHtmlTemplate(context)) state.templateModes.push("inTemplate");
  resetInsertionMode(state);
  if (state.mode !== "beforeHead") state.bodyEl = Option.some(root);
};

/**
 * The state to parse into: a whole document's, or, with a `context` element,
 * a fragment's.
 */
export const start = (
  limits: Limits,
  scripting: boolean,
  context?: { readonly name: string; readonly ns: string },
): TreeState => {
  const element = Option.map(Option.fromUndefinedOr(context), (current) =>
    mkElement(current.name, [], current.ns),
  );
  const state = initialState(limits, scripting, element);
  if (Option.isSome(element)) startFragment(state, element.value);
  return state;
};

/**
 * Process one event. A `switch` on the tag rather than a `$match` table:
 * this runs once per token, and `$match` is one dispatcher shared by every
 * table in the program, so its calls go megamorphic (see `vite.config.ts`).
 */
export const accept = (state: TreeState, ev: TreeEvent): void => {
  state.span = ev.span;
  switch (ev._tag) {
    case "Doctype":
      acceptDoctype(state, ev);
      return;
    case "Comment":
      acceptComment(state, ev);
      return;
    case "ProcessingInstruction":
      acceptProcessingInstruction(state, ev);
      return;
    case "XmlDeclaration":
      return;
    case "CData":
      acceptCData(state, ev);
      return;
    case "Text":
      acceptText(state, ev);
      return;
    case "StartElement":
      acceptStartElement(state, ev);
      return;
    case "EndElement":
      acceptEndElement(state, ev);
      return;
    case "EntityReference":
      // Dropped, as the SAX conversion drops it.
      return;
  }
};

const acceptDoctype = (state: TreeState, ev: Extract<TreeEvent, { _tag: "Doctype" }>): void => {
  if (state.mode !== "initial") return;
  // A lexer event (`Html.parseDocument`) has `null` identifiers, a SAX event `Option`s.
  const publicId = identifier(ev.publicId);
  const systemId = identifier(ev.systemId);
  state.documentMode = documentModeOf(ev.forceQuirks, ev.name, publicId, systemId);
  state.doctype = Option.some(
    Nodes.htmlDoctype(
      // The HTML parser lowercases the DOCTYPE name.
      ev.name.toLowerCase(),
      Option.getOrElse(publicId, () => ""),
      Option.getOrElse(systemId, () => ""),
    ),
  );
  state.mode = "beforeHtml";
};

const acceptComment = (state: TreeState, ev: Extract<TreeEvent, { _tag: "Comment" }>): void => {
  if (state.mode === "afterAfterBody" || state.mode === "afterAfterFrameset") {
    // After </html>: a comment belongs at the document level.
    state.topLevel.push(Nodes.htmlComment(ev.data));
  } else if (
    (state.mode === "afterBody" || state.mode === "afterFrameset") &&
    Option.isSome(state.htmlEl)
  ) {
    // After </body>/frameset: a comment is the html element's last child.
    appendChild(state.htmlEl.value, Nodes.htmlComment(ev.data));
  } else {
    insert(state, Nodes.htmlComment(ev.data));
  }
};

const acceptProcessingInstruction = (
  state: TreeState,
  ev: Extract<TreeEvent, { _tag: "ProcessingInstruction" }>,
): void => {
  // A bogus comment, as the HTML tokenizer makes of `<?target data?>`
  // (only an XML-mode event stream has processing instructions).
  insert(state, Nodes.htmlComment(`?${ev.target}${ev.data === "" ? "" : " " + ev.data}?`));
};

const acceptCData = (state: TreeState, ev: Extract<TreeEvent, { _tag: "CData" }>): void => {
  const cur = adjustedCurrent(state);
  if (cur !== null && cur.ns !== HTML_NS) {
    // Foreign content: a real CDATA section is character data.
    if (String.isNonEmpty(ev.data)) insertText(state, ev.data);
  } else {
    // HTML content: `<![CDATA[…]]>` is a bogus comment.
    insert(state, Nodes.htmlComment("[CDATA[" + ev.data + "]]"));
  }
};

const acceptText = (state: TreeState, ev: Extract<TreeEvent, { _tag: "Text" }>): void => {
  const node = adjustedCurrent(state);
  if (node !== null && usesForeignRules(node, "char")) foreignText(state, ev.data);
  else onText(state, ev.data);
};

const acceptStartElement = (
  state: TreeState,
  ev: Extract<TreeEvent, { _tag: "StartElement" }>,
): void => {
  const name = ev.name.toLowerCase();
  const attrs = ev.attributes.map((attribute) =>
    Nodes.htmlAttribute(attribute.name.toLowerCase(), attribute.value, null, null),
  );
  state.selfClosing = ev.selfClosing;
  const node = adjustedCurrent(state);
  if (node !== null && usesForeignRules(node, "start", name)) {
    if (foreignStart(state, node, name, attrs) === "done") return;
  }
  onStart(state, name, attrs);
};

const acceptEndElement = (
  state: TreeState,
  ev: Extract<TreeEvent, { _tag: "EndElement" }>,
): void => {
  const name = ev.name.toLowerCase();
  const node = adjustedCurrent(state);
  if (node !== null && usesForeignRules(node, "end", name)) {
    if (foreignEnd(state, name) === "done") return;
  }
  onEnd(state, name);
};

/** The end-of-input steps both {@link finish} and {@link finishFragment} take first. */
const closeAtEof = (state: TreeState): void => {
  // Close any templates still open at EOF (the "in template" EOF rule) so a
  // synthesized body never lands inside template contents. Only HTML templates
  // carry a template insertion mode (a foreign <svg template> does not).
  // Each template insertion mode closes one open HTML <template> (a template
  // fragment context has a mode but no element, so it closes nothing).
  Array.forEach(state.templateModes, () => {
    if (Array.some(state.open, isHtmlTemplate)) popOpenThrough(state, isHtmlTemplate);
  });
  state.templateModes.splice(0);

  // An unclosed raw-text/rcdata element (e.g. <script> with no </script>) is
  // popped at EOF (the "text" insertion mode's EOF rule) so that nothing nests
  // inside it.
  popOpenWhile(state, (el) => isRawTextName(state, el.name));
};

/** The fragment case's result: the root element's children (WHATWG step 15). */
export const finishFragment = (state: TreeState): ReadonlyArray<HtmlNode> => {
  closeAtEof(state);
  populateSelectedContent(state);
  const root = state.htmlEl;
  if (Option.isNone(root)) return [];
  const built = freeze(root.value);
  return isHtmlElement(built) ? built.children : [];
};

export const finish = (state: TreeState): HtmlDocument => {
  closeAtEof(state);

  // Ensure a minimal valid document exists (but never add a <body> to a
  // frameset document).
  ensureHtml(state);
  if (Option.isNone(state.headEl)) ensureHead(state);
  const isFrameset = isFramesetMode(state.mode);
  if (Option.isNone(state.bodyEl) && !isFrameset) ensureBody(state);

  populateSelectedContent(state);

  return Nodes.htmlDocument(state.documentMode, state.doctype, Array.map(state.topLevel, freeze));
};
