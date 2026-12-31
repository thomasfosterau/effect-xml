/**
 * Stack-safe tree traversal.
 *
 * The parsers accept documents nested as deeply as `limits.maxDepth` allows
 * (or without bound), so nothing that walks a DOM may recurse once per level:
 * a deep enough document would overflow the call stack. {@link preorder} walks
 * with an explicit stack instead and yields its steps lazily, so a caller can
 * stop early, keep its own per-element state between an element's `Enter` and
 * `Exit`, or fold the steps into a result.
 */
import * as Array from "effect/Array";
import * as Data from "effect/Data";
import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";

/** One step of a walk: entering a node, or leaving an element after its children. */
export type Visit<N> = Data.TaggedEnum<{
  Enter: { readonly node: N };
  Exit: { readonly node: N };
}>;

interface VisitDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: Visit<this["A"]>;
}

const Visit = Data.taggedEnum<VisitDefinition>();

// Taken once: each read of a `Data.taggedEnum` property goes through a Proxy.
const isEnterVisit = Visit.$is("Enter");

/** Is this step entering a node? */
export const isEnter = <N>(step: Visit<N>): step is Extract<Visit<N>, { _tag: "Enter" }> =>
  isEnterVisit(step);

/**
 * The nodes under `roots` in document order: `Enter` for every node, and
 * `Exit` for every node `children` returns an array for (an element, even an
 * empty one) once its children are done. Leaves (`children` returns
 * `undefined`) get no `Exit`.
 *
 * @yields Each `Enter` and `Exit` step, in document order.
 */
/** A node's children for {@link preorder}: `undefined` for a leaf, which has no `Exit` visit. */
export type Children<N> = (node: N) => ReadonlyArray<N> | undefined;

export function* preorder<N>(roots: ReadonlyArray<N>, children: Children<N>): Generator<Visit<N>> {
  const stack: Array<Visit<N>> = roots.toReversed().map((node) => Visit.Enter({ node }));
  for (let step = stack.pop(); step !== undefined; step = stack.pop()) {
    yield step;
    const kids = isEnter(step) ? children(step.node) : undefined;
    if (kids === undefined) continue;
    stack.push(Visit.Exit({ node: step.node }));
    for (let index = kids.length - 1; index >= 0; index--) {
      const kid = kids[index];
      if (kid !== undefined) stack.push(Visit.Enter({ node: kid }));
    }
  }
}

/** A DOM node, by the fields that hold its children. */
interface TreeNode {
  readonly _tag?: string;
  readonly children?: unknown;
  readonly content?: unknown;
}

/**
 * A node's own fields but its children. The rest is a plain object, so that `Equal` reads no
 * getters: one that derives from the children, as `elements` does, makes it visit every level
 * twice, which doubles the time with each.
 */
const fieldsOf = <N extends TreeNode>({ children: _children, content: _content, ...rest }: N) =>
  rest;

type Pair<N> = readonly [N, N];

/** The pairs of children left to compare once two nodes are equal in themselves, if they are. */
const pairsUnder = <N extends TreeNode>(
  [firstValue, secondValue]: Pair<N>,
  children: Children<N>,
): Option.Option<ReadonlyArray<Pair<N>>> => {
  if (firstValue === secondValue) return Option.some([]);
  const kids = children(firstValue);
  const others = children(secondValue);
  if (kids === undefined || others === undefined) {
    return kids === others && Equal.equals(firstValue, secondValue)
      ? Option.some([])
      : Option.none();
  }
  return kids.length === others.length && Equal.equals(fieldsOf(firstValue), fieldsOf(secondValue))
    ? Option.some(Array.zip(kids, others))
    : Option.none();
};

/** Are the trees under `firstValue` and `secondValue` equal by value? Leaves are compared with `Equal`. */
export const sameTree = <N extends TreeNode>(
  firstValue: N,
  secondValue: N,
  children: Children<N>,
): boolean => {
  const stack: Array<Pair<N>> = [[firstValue, secondValue]];
  for (let pair = stack.pop(); pair !== undefined; pair = stack.pop()) {
    const under = pairsUnder(pair, children);
    if (Option.isNone(under)) return false;
    for (const next of under.value) stack.push(next);
  }
  return true;
};

/** A hash of the tree under `root`, equal for trees that {@link sameTree} finds equal. */
export const hashTree = <N extends TreeNode>(root: N, children: Children<N>): number => {
  const stack = [root];
  let hash = 0;
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    const kids = children(node);
    hash = Hash.combine(hash)(
      kids === undefined ? Hash.hash(node) : Hash.combine(kids.length)(Hash.hash(fieldsOf(node))),
    );
    for (const kid of kids ?? []) stack.push(kid);
  }
  return Hash.optimize(hash);
};
