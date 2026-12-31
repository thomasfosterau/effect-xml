/**
 * Streamed selection: matching elements against the selection steps of a
 * streamable query (`internal/xquery/stream/analyze.ts`) at each start tag,
 * from the element's name, its attributes and which steps its ancestors
 * matched.
 *
 * `XQuery.stream` matches the steps of any streamable query. `Sax.select`
 * and `Xsd.select` take an `Xml.XPath` path, which this module translates to
 * the XQuery syntax tree and runs through the same analysis, keeping to the
 * part of it they have always accepted: `child` and `descendant` (`//`) steps
 * with element name tests, and predicates on the element's own attributes
 * and name, evaluated as XPath 1.0 (`Xml.XPath`) evaluates them.
 */
import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type { QName } from "../Name.ts";
import { Cursor } from "../Xml/Cursor.ts";
import type { XmlElement } from "../Xml/Node.ts";
import {
  compile,
  test,
  XPathError,
  type CompileOptions,
  type Expr as XPathExpr,
  type NodeTest as XPathNodeTest,
  type Path,
  type Step as XPathStep,
} from "../Xml/XPath.ts";
import type { EQName, Expr as ExprT, NodeTest as NodeTestT } from "./xquery/parser/ast.ts";
import { Expr, NodeTest } from "./xquery/parser/ast.ts";
import {
  analyze,
  failed,
  type ElementTest,
  type Plan,
  type Resolve,
  type StepAxis,
} from "./xquery/stream/analyze.ts";

/** A selection step, with its predicates in whatever form the selector evaluates. */
export interface MatchStep<P> {
  readonly axis: StepAxis;
  readonly test: ElementTest;
  readonly predicates: ReadonlyArray<P>;
  /** Whether a predicate needs the element's position among its siblings. */
  readonly positional: boolean;
}

/** A step of an `Xml.XPath` path: its predicates test a cursor on the element (with no content). */
export type StreamStep = MatchStep<(cursor: Cursor) => boolean>;

/** Which steps an element matched, and which it or an ancestor matched. */
export interface StepLevel {
  /** Indices of the steps that match at this element, ascending. */
  readonly matched: ReadonlyArray<number>;
  /** Indices of the steps that match here or at an ancestor, ascending. */
  readonly reached: ReadonlyArray<number>;
  /**
   * For each positional step, how many of this element's children have
   * passed its test and each of its predicates so far.
   */
  counts?: Array<Array<number> | undefined>;
}

/** No steps: shared by every level that matches none, so most elements allocate nothing. */
const none: ReadonlyArray<number> = [];

/** The level of an element that matches no step, under an ancestor that matched none either. */
export const unmatched: StepLevel = { matched: none, reached: none };

/** The part of an element's name a name test reads. */
export type ExpandedName = Pick<QName, "local" | "namespace">;

/** Whether `name` passes an element test. */
const namePasses = (elementTest: ElementTest, name: ExpandedName): boolean =>
  elementTest._tag === "Name"
    ? name.local === elementTest.local && uriOf(name) === elementTest.namespace
    : (elementTest.namespace === undefined || uriOf(name) === elementTest.namespace) &&
      (elementTest.local === undefined || name.local === elementTest.local);

/** A name's namespace URI, `""` for none: an element test's form. */
const uriOf = (name: ExpandedName): string =>
  Option.isSome(name.namespace) ? name.namespace.value : "";

/** `a ∪ b`, both ascending; `left` itself when `right` adds nothing. */
const union = (
  left: ReadonlyArray<number>,
  right: ReadonlyArray<number>,
): ReadonlyArray<number> => {
  if (Array.isReadonlyArrayEmpty(right)) return left;
  if (Array.isReadonlyArrayEmpty(left)) return right;
  const out: Array<number> = [];
  let index = 0;
  let innerIndex = 0;
  while (index < left.length || innerIndex < right.length) {
    const xValue = left[index] ?? Infinity;
    const yValue = right[innerIndex] ?? Infinity;
    out.push(Math.min(xValue, yValue));
    if (xValue <= yValue) index++;
    if (yValue <= xValue) innerIndex++;
  }
  return out.length === left.length ? left : out;
};

/** Whether step `index` can match at an element, from what it and its parent matched. */
const follows = (
  axis: StepAxis,
  index: number,
  up: StepLevel | undefined,
  here: ReadonlyArray<number>,
): boolean => {
  if (axis === "child")
    return index === 0 ? up === undefined : up !== undefined && up.matched.includes(index - 1);
  if (axis === "descendant")
    return index === 0 || (up !== undefined && up.reached.includes(index - 1));
  if (axis === "self") return index > 0 && here.includes(index - 1);
  return (
    index === 0 || here.includes(index - 1) || (up !== undefined && up.reached.includes(index - 1))
  );
};

/** The counters of a positional step at a parent level, made on first use. */
const countsOf = (level: StepLevel, step: number, predicates: number): Array<number> => {
  const all = (level.counts ??= []);
  const counts = all[step];
  if (counts !== undefined) return counts;
  const made = Array.makeBy(predicates, () => 0);
  all[step] = made;
  return made;
};

/**
 * Whether an element passes step `index`'s predicates, each given the element's
 * position among the siblings (counted on `parent`) that passed the step's
 * test and the predicates before it.
 */
const predicatesPass = <P>(
  step: MatchStep<P>,
  index: number,
  parent: StepLevel,
  passes: (predicate: P, position: number) => boolean,
): boolean => {
  if (!step.positional) return step.predicates.every((predicate) => passes(predicate, 1));
  const counts = countsOf(parent, index, step.predicates.length);
  return step.predicates.every((predicate, offset) => {
    const position = (counts[offset] ?? 0) + 1;
    counts[offset] = position;
    return passes(predicate, position);
  });
};

/**
 * The steps an element matches, given its parent's level (`undefined` for
 * the document element; `root` is the document node's level, which counts
 * positions among its children). A name test reads `name` alone; `passes`
 * decides a predicate, given the element's position among the siblings that
 * passed the step's test and its earlier predicates. When `fresh`, the level
 * is never the shared {@link unmatched} (positions are counted on it).
 */
export const advanceWith = <P>(
  steps: ReadonlyArray<MatchStep<P>>,
  up: StepLevel | undefined,
  root: StepLevel,
  name: ExpandedName,
  passes: (predicate: P, position: number) => boolean,
  fresh: boolean,
): StepLevel => {
  let found: Array<number> | undefined;
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    if (step === undefined || !follows(step.axis, index, up, found ?? none)) continue;
    if (namePasses(step.test, name) && predicatesPass(step, index, up ?? root, passes))
      (found ??= []).push(index);
  }
  const matched = found ?? none;
  const reached = up === undefined ? none : up.reached;
  return !fresh && matched === none && reached === none
    ? unmatched
    : { matched, reached: union(reached, matched) };
};

/**
 * The steps an element matches, given its parent's level (`None` for the
 * document element), for an `Xml.XPath` path. `element` is built at most
 * once, and only when a step with predicates passes its name test (only its
 * name and attributes are read).
 */
export const advance = (
  steps: ReadonlyArray<StreamStep>,
  parent: Option.Option<StepLevel>,
  name: ExpandedName,
  element: () => XmlElement,
): StepLevel => {
  let cursor: Cursor | undefined;
  return advanceWith(
    steps,
    Option.getOrUndefined(parent),
    unmatched,
    name,
    (predicate) => predicate((cursor ??= Cursor.root(element()))),
    false,
  );
};

/** Whether a level matched the whole selection. */
export const matchesAll = <P>(steps: ReadonlyArray<MatchStep<P>>, level: StepLevel): boolean =>
  level.matched.includes(steps.length - 1);

// -----------------------------------------------------------------------------
// `Xml.XPath` paths
// -----------------------------------------------------------------------------

/** A name already resolved: `Q{uri}local`. */
const resolvedName = (namespace: Option.Option<string>, local: string): EQName => ({
  prefix: Option.none(),
  local,
  uri: Option.orElseSome(namespace, () => ""),
  offset: 0,
});

/** A function name of the XPath subset: an unprefixed name, in `fn:` by default. */
const functionName = (local: string): EQName => ({
  prefix: Option.none(),
  local,
  uri: Option.none(),
  offset: 0,
});

const FN = "http://www.w3.org/2005/xpath-functions";

/** Every name of a translated path is resolved already, or a function name in `fn:`. */
const resolveTranslated: Resolve = (name) => ({
  uri: Option.getOrElse(name.uri, () => FN),
  local: name.local,
});

const nodeTest = (target: XPathNodeTest): NodeTestT =>
  Match.valueTags(target, {
    Name: (name) => NodeTest.Name({ name: resolvedName(name.namespace, name.local) }),
    Any: (node) =>
      NodeTest.Wildcard({
        wildcard: {
          prefix: Option.none(),
          uri:
            node.namespace === undefined
              ? Option.none()
              : Option.orElseSome(node.namespace, () => ""),
          local: Option.none(),
          offset: 0,
        },
      }),
    Text: () => NodeTest.Kind({ test: { _tag: "Text" } }),
    Node: () => NodeTest.Kind({ test: { _tag: "AnyKind" } }),
  });

/** A translated step and the step it was translated from. */
interface Translated {
  readonly step: ExprT;
  readonly source: XPathStep;
}

const translateExpr = (expr: XPathExpr): ExprT =>
  Match.valueTags(expr, {
    Path: (path) =>
      Expr.Path({
        root: path.path.absolute ? "root" : "relative",
        steps: path.path.steps.map((step) => translateStep(step).step),
        offset: 0,
      }),
    Number: (node) => Expr.DoubleLiteral({ value: String(node.value), offset: 0 }),
    Literal: (literal) => Expr.StringLiteral({ value: literal.value, offset: 0 }),
    Call: (call) =>
      Expr.FunctionCall({
        name: functionName(call.fn),
        args: call.args.map(translateExpr),
        offset: 0,
      }),
    Binary: (binary) =>
      Expr.Binary({
        op: binary.op,
        left: translateExpr(binary.left),
        right: translateExpr(binary.right),
        offset: 0,
      }),
  });

const translateStep = (source: XPathStep): Translated => ({
  step: Expr.AxisStep({
    axis: source.axis,
    test: nodeTest(source.test),
    predicates: source.predicates.map(translateExpr),
    offset: 0,
  }),
  source,
});

/** Why a plan is outside what `Sax.select` and `Xsd.select` accept, if it is. */
const beyondXPath = (plan: Plan): string | undefined => {
  const [op] = plan.operations;
  if (op !== undefined) {
    if (op.kind === "filter")
      return "predicates can only test the element's own attributes and name, not positions or content";
    return Expr.$is("AxisStep")(op.expr) && op.expr.axis !== "child"
      ? `the ${op.expr.axis} axis can't be streamed`
      : "only element name tests can be streamed";
  }
  const step = plan.steps.find(
    (selectionStep) => selectionStep.axis !== "child" && selectionStep.axis !== "descendant",
  );
  if (step !== undefined) return `the ${step.axis} axis can't be streamed`;
  return plan.steps.some((selectionStep) => selectionStep.positional)
    ? "predicates can only test the element's own attributes and name, not positions or content"
    : undefined;
};

/** The streamable form of a path, or why it has none. */
const toStreamSteps = (path: Path): ReadonlyArray<StreamStep> | string => {
  const translated = path.path.steps.map(translateStep);
  const plan = analyze(
    Expr.Path({
      root: path.path.absolute ? "root" : "relative",
      steps: translated.map((target) => target.step),
      offset: 0,
    }),
    resolveTranslated,
  );
  if (failed(plan)) return plan.reason;
  const beyond = beyondXPath(plan);
  if (beyond !== undefined) return beyond;
  return plan.steps.map((step): StreamStep => {
    // Predicates are evaluated as written, by `Xml.XPath`.
    const source = translated.find((target) => target.step === step.source)?.source;
    return {
      axis: step.axis,
      test: step.test,
      positional: false,
      predicates: step.predicates.map((predicate) => {
        const written = source?.predicates[step.source.predicates.indexOf(predicate.expr)];
        return (cursor) => written !== undefined && test(written, cursor);
      }),
    };
  });
};

/**
 * Compile a path (or take a compiled one) and check it can be streamed: its
 * steps, or the `XPathError` that says why not.
 */
export const compileStreamable = (
  path: string | Path,
  options: CompileOptions | undefined,
): Result.Result<ReadonlyArray<StreamStep>, XPathError> =>
  Result.flatMap(
    Predicate.isString(path) ? compile(path, options) : Result.succeed(path),
    (compiled) => {
      const steps = toStreamSteps(compiled);
      return Predicate.isString(steps)
        ? Result.fail(new XPathError({ expression: compiled.expression, offset: 0, reason: steps }))
        : Result.succeed(steps);
    },
  );
