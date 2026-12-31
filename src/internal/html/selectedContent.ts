import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { HTML_NS } from "../../Html/Namespaces.ts";
import type { TreeState } from "./state.ts";
import { type MElement, adoptChildren, cloneMNode, isElementNode } from "./workingTree.ts";

/** The element children of `el` that belong to `select` (not nested selects). */
const ownChildren = (select: MElement, el: MElement): Array<MElement> =>
  Array.filter(
    Array.filter(el.children, isElementNode),
    (child) => child.name !== "select" || child === select,
  );

/** The options of `select` below `el`, in tree order. */
const optionsOf = (select: MElement, el: MElement): Array<MElement> =>
  Array.flatMap(ownChildren(select, el), (mElement) =>
    mElement.name === "option" && mElement.ns === HTML_NS
      ? [mElement, ...optionsOf(select, mElement)]
      : optionsOf(select, mElement),
  );

/** The first `<option selected>`, else the first option. */
const findSelected = (select: MElement): Option.Option<MElement> => {
  const options = optionsOf(select, select);
  return Option.orElse(
    Array.findFirst(options, (option) => option.attrs.some((attr) => attr.name === "selected")),
    () => Array.head(options),
  );
};

/** Fill the `<selectedcontent>`s of `select` below `el` with copies of `option`'s children. */
const fill = (select: MElement, el: MElement, option: MElement): void =>
  Array.forEach(ownChildren(select, el), (mElement) => {
    if (mElement.name === "selectedcontent" && mElement.ns === HTML_NS) {
      adoptChildren(mElement, Array.map(option.children, cloneMNode));
    } else {
      fill(select, mElement, option);
    }
  });

const visit = (el: MElement): void => {
  if (el.name === "select" && el.ns === HTML_NS) {
    const option = findSelected(el);
    if (Option.isSome(option)) fill(el, el, option.value);
  }
  Array.forEach(Array.filter(el.children, isElementNode), visit);
};

/**
 * Fill each `<selectedcontent>` with a deep clone of its select's currently
 * selected option (the first `<option selected>`, else the first option).
 */
export const populateSelectedContent = (state: TreeState): void => {
  if (state.hasSelectedContent) Array.forEach(Array.filter(state.topLevel, isElementNode), visit);
};
