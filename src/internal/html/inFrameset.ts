import * as Option from "effect/Option";
import { insertElement } from "./insert.ts";
import { current, popOpen, truncateOpen } from "./stack.ts";
import type { Attributes, TreeState } from "./state.ts";
import { ensureHead } from "./structure.ts";
import { detach } from "./workingTree.ts";

/** A `<frameset>` start tag, in any insertion mode. */
export const startFrameset = (state: TreeState, attrs: Attributes): void => {
  // Before/after head with no body yet: this is a frameset document.
  if (
    Option.isNone(state.bodyEl) &&
    (state.mode === "initial" ||
      state.mode === "beforeHtml" ||
      state.mode === "beforeHead" ||
      state.mode === "inHead" ||
      state.mode === "afterHead")
  ) {
    ensureHead(state);
    if (current(state)?.name === "head") popOpen(state);
    insertElement(state, "frameset", attrs);
    state.mode = "inFrameset";
    return;
  }
  // In body: only a frameset-ok document with a real <body> as the second
  // open element may be replaced; otherwise ignore the token.
  if (state.mode === "inFrameset") {
    insertElement(state, "frameset", attrs);
    return;
  }
  const body = state.open[1];
  if (state.framesetOk && body !== undefined && body.name === "body") {
    detach(body);
    truncateOpen(state, 1);
    state.bodyEl = Option.none();
    insertElement(state, "frameset", attrs);
    state.mode = "inFrameset";
  }
  // else: ignore the token.
};

/** A start tag "in frameset". */
export const inFramesetStart = (state: TreeState, name: string, attrs: Attributes): void => {
  // noframes is routed through the in-head handling earlier in onStart; other
  // tags are ignored.
  if (name === "frameset") {
    insertElement(state, "frameset", attrs);
  } else if (name === "frame") {
    insertElement(state, "frame", attrs);
    popOpen(state);
  }
};

/** A `</frameset>` end tag "in frameset". */
export const endFrameset = (state: TreeState): void => {
  if (current(state)?.name === "html") return; // fragment edge: ignore
  popOpen(state);
  if (current(state)?.name !== "frameset") state.mode = "afterFrameset";
};
