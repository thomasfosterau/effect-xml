import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { HTML_NS } from "../../Html/Namespaces.ts";
import type { TreeState } from "./state.ts";
import { type MElement, adoptChildren, cloneMNode, isElementNode } from "./workingTree.ts";

/** The element children of `el` that belong to `select` (not nested selects). */
const ownChildren = (select: MElement, el: MElement): Array<MElement> =>
  Arr.filter(Arr.filter(el.children, isElementNode), (c) => c.name !== "select" || c === select);

/** The options of `select` below `el`, in tree order. */
const optionsOf = (select: MElement, el: MElement): Array<MElement> =>
  Arr.flatMap(ownChildren(select, el), (c) =>
    c.name === "option" && c.ns === HTML_NS ? [c, ...optionsOf(select, c)] : optionsOf(select, c),
  );

/** The first `<option selected>`, else the first option. */
const findSelected = (select: MElement): Option.Option<MElement> => {
  const options = optionsOf(select, select);
  return Option.orElse(
    Arr.findFirst(options, (o) => o.attrs.some((a) => a.name === "selected")),
    () => Arr.head(options),
  );
};

/** Fill the `<selectedcontent>`s of `select` below `el` with copies of `option`'s children. */
const fill = (select: MElement, el: MElement, option: MElement): void =>
  Arr.forEach(ownChildren(select, el), (c) => {
    if (c.name === "selectedcontent" && c.ns === HTML_NS) {
      adoptChildren(c, Arr.map(option.children, cloneMNode));
    } else {
      fill(select, c, option);
    }
  });

const visit = (el: MElement): void => {
  if (el.name === "select" && el.ns === HTML_NS) {
    const option = findSelected(el);
    if (Option.isSome(option)) fill(el, el, option.value);
  }
  Arr.forEach(Arr.filter(el.children, isElementNode), visit);
};

/**
 * Fill each `<selectedcontent>` with a deep clone of its select's currently
 * selected option (the first `<option selected>`, else the first option).
 */
export const populateSelectedContent = (state: TreeState): void => {
  if (state.hasSelectedContent) Arr.forEach(Arr.filter(state.topLevel, isElementNode), visit);
};
