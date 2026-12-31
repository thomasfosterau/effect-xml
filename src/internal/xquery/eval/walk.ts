/**
 * A generic walk over the query's syntax tree: every field of every node,
 * whatever its variant. The path compiler uses it to see whether a
 * predicate calls `position()` or `last()` anywhere inside it, which decides
 * whether `//x[p]` may be evaluated as `descendant::x[p]`; listing the
 * fields of all fifty-odd expression variants by hand would be a second copy
 * of the AST to keep in step. The tree is bounded by the query, so the
 * recursion is too.
 */
import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import { Expr, ItemType, NodeTest } from "../parser/ast.ts";

/** The functions whose value depends on the position or size of the focus, or may (`function-lookup`). */
const focusFunctions: ReadonlyArray<string> = ["position", "last", "function-lookup"];

/**
 * Whether an AST value calls or refers to (`position#0`) a function that may
 * read the focus position or size, by local name in any namespace: a cautious
 * test.
 */
const isFocusCall = (item: unknown): boolean => {
  if (!(Predicate.isTagged(item, "FunctionCall") || Predicate.isTagged(item, "NamedFunctionRef")))
    return false;
  if (!Predicate.hasProperty(item, "name") || !Predicate.hasProperty(item.name, "local"))
    return false;
  const local = item.name.local;
  return focusFunctions.some((focusFunction) => focusFunction === local);
};

/** Whether some part of an AST value passes `test`. */
const someNode = (value: unknown, test: (x: unknown) => boolean): boolean => {
  if (test(value)) return true;
  if (globalThis.Array.isArray(value))
    return value.some((innerValue) => someNode(innerValue, test));
  return (
    Predicate.isObject(value) &&
    Object.values(value).some((innerValue) => someNode(innerValue, test))
  );
};

/** Whether an expression calls `position()` or `last()` anywhere within it. */
export const callsFocusFunction = (entry: Expr): boolean => someNode(entry, isFocusCall);

/** Whether a step is `descendant-or-self::node()` without predicates: the step `//` stands for. */
export const isDescendantOrSelfNode = (entry: Expr): boolean =>
  Expr.$is("AxisStep")(entry) &&
  entry.axis === "descendant-or-self" &&
  Array.isReadonlyArrayEmpty(entry.predicates) &&
  NodeTest.$is("Kind")(entry.test) &&
  ItemType.$is("AnyKind")(entry.test.test);
