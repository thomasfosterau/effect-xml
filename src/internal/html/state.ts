/**
 * The state of HTML tree construction. Every insertion mode is a set of plain
 * functions over it; `treeBuilder.ts` is the entry point.
 */
import * as Option from "effect/Option";
import type { HtmlAttribute, HtmlDoctype, HtmlDocumentMode } from "../../Html/Node.ts";
import type { Limits } from "../../Limits.ts";
import { type Span, origin } from "../../Position.ts";
import { TagCounts } from "../tagSet.ts";
import type { MElement, MNode } from "./workingTree.ts";

// Markers in the active-formatting list are introduced by table/applet/object/
// marquee/template scoping, which is handled leniently for now; the type is kept
// so the reconstruct/push logic already accounts for them.
type Marker = { readonly marker: true };

export const MARKER: Marker = { marker: true };

export type FormattingEntry = MElement | Marker;

export const isMarker = (entry: FormattingEntry): entry is Marker => "marker" in entry;

export const isFormattingElement = (entry: FormattingEntry): entry is MElement => !isMarker(entry);

export type Mode =
  | "initial"
  | "beforeHtml"
  | "beforeHead"
  | "inHead"
  | "inHeadNoscript"
  | "afterHead"
  | "inBody"
  | "inTable"
  | "inTableBody"
  | "inRow"
  | "inCell"
  | "inCaption"
  | "inColumnGroup"
  | "inSelect"
  | "inSelectInTable"
  | "inTemplate"
  | "inFrameset"
  | "afterFrameset"
  | "afterAfterFrameset"
  | "afterBody"
  | "afterAfterBody";

/** A table insertion mode whose stray content is foster-parented out of the table. */
export const isFosteringMode = (mode: Mode): boolean =>
  mode === "inTable" || mode === "inTableBody" || mode === "inRow";

/** One of the modes of a frameset document, which has no body. */
export const isFramesetMode = (mode: Mode): boolean =>
  mode === "inFrameset" || mode === "afterFrameset" || mode === "afterAfterFrameset";

/** The attributes of the tag being processed; an element inserted for it owns the array. */
export type Attributes = Array<HtmlAttribute>;

/**
 * What an insertion mode did with a tag: `done` with it, or left it to the
 * "in body" rules, or changed the mode and has it `reprocess`ed in the new one.
 */
export type Outcome = "done" | "inBody" | "reprocess";

/**
 * The state of one parse, shared by every insertion mode.
 */
export interface TreeState {
  mode: Mode;
  /**
   * The stack of open elements, for `stack.ts` only: its functions keep
   * {@link openNames} in step. Everything else reads it through `open`.
   */
  readonly stack: Array<MElement>;
  readonly open: ReadonlyArray<MElement>;
  /**
   * How many open elements bear each name. A scope check for a name with no
   * open element is then O(1) instead of a walk of the whole stack, which
   * keeps a deeply nested document linear (a block start tag asks whether a
   * `p` is in button scope).
   */
  readonly openNames: TagCounts;
  /** The list of active formatting elements. */
  readonly afe: Array<FormattingEntry>;
  /** The stack of template insertion modes (one entry per open `<template>`). */
  readonly templateModes: Array<Mode>;
  readonly topLevel: Array<MNode>;
  doctype: Option.Option<HtmlDoctype>;
  htmlEl: Option.Option<MElement>;
  headEl: Option.Option<MElement>;
  bodyEl: Option.Option<MElement>;
  /** When set, insertions are foster-parented out of an open table. */
  foster: boolean;
  /** Self-closing flag of the start tag currently being processed. */
  selfClosing: boolean;
  /** The frameset-ok flag: whether a `<frameset>` may still replace the body. */
  framesetOk: boolean;
  /** Set after `<pre>` / `<listing>` / `<textarea>`: a single leading newline is dropped. */
  ignoreLeadingNewline: boolean;
  /** The form element pointer (at most one open form outside templates). */
  formEl: Option.Option<MElement>;
  /**
   * The document mode: quirks with no DOCTYPE (or a legacy one), which
   * affects e.g. whether `<table>` closes a `<p>`.
   */
  documentMode: HtmlDocumentMode;
  /**
   * Whether a `<selectedcontent>` was ever inserted: only then does the
   * end-of-input walk that fills them have anything to do.
   */
  hasSelectedContent: boolean;
  /** The span of the token being processed (for a depth limit error). */
  span: Span;
  readonly limits: Limits;
  /** The scripting flag: `<noscript>` content is raw text when set. */
  readonly scripting: boolean;
  /** The fragment case's context element (never inserted); none for a document. */
  readonly context: Option.Option<MElement>;
}

/** The state before the first token. */
export const initialState = (
  limits: Limits,
  scripting: boolean,
  context: Option.Option<MElement>,
): TreeState => {
  const stack: Array<MElement> = [];
  return {
    mode: "initial",
    stack,
    open: stack,
    openNames: new TagCounts(),
    afe: [],
    templateModes: [],
    topLevel: [],
    doctype: Option.none(),
    htmlEl: Option.none(),
    headEl: Option.none(),
    bodyEl: Option.none(),
    foster: false,
    selfClosing: false,
    framesetOk: true,
    ignoreLeadingNewline: false,
    formEl: Option.none(),
    documentMode: "quirks",
    hasSelectedContent: false,
    span: { start: origin, end: origin },
    limits,
    scripting,
    context,
  };
};
