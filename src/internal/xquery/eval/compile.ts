/**
 * The evaluator: a query's syntax tree compiled, once, to closures.
 *
 * Each expression becomes a {@link Code}, a function from a {@link Ctx} (the
 * focus, the current frame, the dynamic context) to a sequence; an
 * expression's code calls its operands' code, so evaluation is direct calls
 * with no tree walk and no dispatch on node kinds. Names, types, functions
 * and frame slots are all resolved here, at compile time. Errors are raised
 * (see `raise.ts`) at the offset of the expression that fails.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { QName } from "../../../Name.ts";
import type { Query } from "../../../XQuery/Compile.ts";
import { AtomicValue, atomicString } from "../atomic.ts";
import {
  ArrayItem,
  atomize,
  effectiveBooleanValue,
  FunctionItem,
  isNode,
  MapItem,
  type Item,
  type Sequence,
} from "../item.ts";
import { compareDocumentOrder, XdmNode } from "../node.ts";
import { scopeOf, type ExpandedName } from "../parser/analyze.ts";
import type {
  BinaryOp,
  Decl as DeclT,
  EQName,
  Expr as ExprT,
  KeySpecifier as KeySpecifierT,
  Param,
  SequenceType as SequenceTypeT,
  SingleType,
} from "../parser/ast.ts";
import { Decl, Expr, KeySpecifier, Module, NodeTest } from "../parser/ast.ts";
import { accepts, builtinArities, Namespaces } from "../parser/builtins.ts";
import { atomicType, AtomicTypes, derivesFrom, type AtomicType } from "../types.ts";
import { arithmetic, unary, type ArithOp } from "./arith.ts";
import { combineNodes, documentOrder } from "./axes.ts";
import { bindFor, checkType, flwor, type Bound } from "./flwor.ts";
import {
  compAttribute,
  compComment,
  compDocument,
  compElement,
  compNamespace,
  compPI,
  compText,
  dirComment,
  dirElement,
  dirPI,
} from "./construct.ts";
import { castAtomic, toNumber } from "./cast.ts";
import { compatibleArgument, numericOperand } from "./compat.ts";
import { collationFor } from "./functions/collation.ts";
import {
  compareCodepoints,
  generalCompare,
  generalCompareCompatible,
  generalToValue,
  valueCompare,
  atomicDeepEqual,
  type StringOrder,
  type ValueOp,
} from "./compare.ts";
import { codepointCollation } from "../parser/context.ts";
import type { Statics } from "./functions/define.ts";
import { lookupBuiltin, paramType, type Builtin } from "./functions/registry.ts";
import { atomOf } from "./functions/values.ts";
import { gatherMap } from "./gather.ts";
import {
  concat,
  type Held,
  heldSize,
  isLazy,
  itemAt,
  iterate,
  rangeArray,
  rangeOf,
  rangeSum,
  reversedOf,
  sliceOf,
  toArray,
} from "./held.ts";
import {
  asLazy,
  boundIndex,
  compareLazy,
  lazyCode,
  lazyOf,
  withLazy,
  type LazyCode,
} from "./lazy.ts";
import { axisStepCode, filterCode, pathCode } from "./path.ts";
import { catching, notImplemented, orElse, raise, raiseError, unwrap, withCall } from "./raise.ts";
import {
  anySequence,
  arityOf,
  arrayMember,
  callFunction,
  Closure,
  contextItem,
  Ctx,
  isCallable,
  singleAtomic,
  type Code,
  type Dynamic,
  type SeqType,
  type Signature,
} from "./runtime.ts";
import {
  bindExpanded,
  bindLocal,
  clark,
  Layout,
  resolve,
  slotIn,
  staticsOf,
  type GlobalVar,
  Program,
  type Scope,
  type UserFunction,
} from "./scope.ts";
import {
  anySingleItem,
  coerce,
  coerceHeld,
  matchHeld,
  matchType,
  sequenceMatches,
  sequenceType,
  signatureOf,
  singleItemType,
} from "./seqtype.ts";
import { uriOf } from "../../qnames.ts";

const empty: Sequence = [];
const bool = (flag: boolean): Sequence => [AtomicValue.boolean(flag)];
const TRUE = /*#__PURE__*/ bool(true);
const FALSE = /*#__PURE__*/ bool(false);
const toBool = (flag: boolean): Sequence => (flag ? TRUE : FALSE);

const ebv = (state: Sequence, offset: number): boolean =>
  unwrap(effectiveBooleanValue(state), offset);

// -----------------------------------------------------------------------------
// Literals, variables, sequences
// -----------------------------------------------------------------------------

const constant =
  (value: Sequence): Code =>
  () =>
    value;

const decimalLiteral = (text: string, offset: number): AtomicValue =>
  castAtomic(AtomicValue.string(text), AtomicTypes.decimal, undefined, offset);

/** The value of a global variable, computing it on first read; `err:XQDY0054` for a circular definition. */
const evaluating: Sequence = [];

const globalValue = (program: Program, dyn: Dynamic, index: number, offset: number): Held => {
  const known = dyn.globals[index];
  if (known === evaluating) return raise("XQDY0054", "a global variable depends on itself", offset);
  if (known !== undefined) return known;
  const globalVar = program.globals[index];
  if (globalVar === undefined) return raise("XPST0008", "an unknown global variable", offset);
  dyn.globals[index] = evaluating;
  const value = computeGlobal(globalVar, dyn, offset);
  dyn.globals[index] = value;
  return value;
};

const computeGlobal = (globalVar: GlobalVar, dyn: Dynamic, offset: number): Held => {
  const supplied = globalVar.external
    ? Option.getOrUndefined(HashMap.get(dyn.externals, globalVar.clark))
    : undefined;
  const value =
    supplied ??
    (globalVar.init === undefined
      ? raise(
          "XPDY0002",
          `no value was given for the external variable $${globalVar.clark}`,
          offset,
        )
      : asLazy(globalVar.init)(new Ctx(dyn.initialContext, 1, 1, [], dyn)));
  if (globalVar.type === undefined) return value;
  // A value the host supplies is converted to the declared type; an
  // initializer's value must match it as it is (XQuery 3.1 §4.16).
  return supplied === undefined
    ? matchHeld(globalVar.type, value, `the variable $${globalVar.clark}`, offset)
    : coerceHeld(globalVar.type, value, `the variable $${globalVar.clark}`, offset);
};

const varRef = (entry: Extract<ExprT, { readonly _tag: "VarRef" }>, scope: Scope): Code => {
  const key = clark(resolve(scope, entry.name, "variable"));
  const option = HashMap.get(scope.vars, key);
  if (Option.isSome(option) && option.value.kind === "local") {
    const slot = slotIn(scope.layout, option.value.binding);
    return lazyCode((ctx) => ctx.frame[slot] ?? empty, entry.offset);
  }
  const index =
    Option.isSome(option) && option.value.kind === "global"
      ? option.value.index
      : scope.program.globalIndex(key);
  if (index === undefined)
    return raise("XPST0008", `the variable $${key} is not declared`, entry.offset);
  const program = scope.program;
  return lazyCode((ctx) => globalValue(program, ctx.dyn, index, entry.offset), entry.offset);
};

const sequence = (codes: ReadonlyArray<Code>): Code => {
  const [only] = codes;
  if (Array.isReadonlyArrayEmpty(codes)) return constant(empty);
  if (codes.length === 1 && only !== undefined) return only;
  const code: Code = (ctx) => gatherMap(codes, (current) => current(ctx)).flat();
  if (!codes.some((current) => Option.isSome(lazyOf(current)))) return code;
  // A range among the items: the sequence is held lazily too.
  const parts = codes.map(asLazy);
  return withLazy(code, (ctx) => concat(gatherMap(parts, (part) => part(ctx))));
};

// -----------------------------------------------------------------------------
// Operators
// -----------------------------------------------------------------------------

/** An optional single atomic operand of a value comparison or `to`. */
const optionalAtomic = (state: Sequence, what: string, offset: number): AtomicValue | undefined => {
  const atoms = unwrap(atomize(state), offset);
  const [atomicValue] = atoms;
  if (atoms.length > 1)
    return raise("XPTY0004", `${what} must be at most one atomic value`, offset);
  return atomicValue;
};

/** How strings compare under the static context's default collation. */
const defaultStrings = (scope: Scope, offset: number): StringOrder => {
  const { defaultCollation, baseUri } = scope.statics.context;
  return defaultCollation === codepointCollation
    ? compareCodepoints
    : collationFor(defaultCollation, baseUri, offset).compare;
};

const valueComparison =
  (op: ValueOp, firstCode: Code, secondCode: Code, offset: number, strings: StringOrder): Code =>
  (ctx) => {
    const firstAtomicValue = optionalAtomic(
      firstCode(ctx),
      "an operand of a value comparison",
      offset,
    );
    const secondAtomicValue = optionalAtomic(
      secondCode(ctx),
      "an operand of a value comparison",
      offset,
    );
    if (firstAtomicValue === undefined || secondAtomicValue === undefined) return empty;
    return toBool(
      valueCompare(
        op,
        firstAtomicValue,
        secondAtomicValue,
        ctx.dyn.implicitTimezone,
        offset,
        strings,
      ),
    );
  };

const optionalNode = (state: Sequence, offset: number): XdmNode | undefined => {
  const [item] = state;
  if (Array.isReadonlyArrayEmpty(state)) return undefined;
  return state.length === 1 && item !== undefined && isNode(item)
    ? item
    : raise("XPTY0004", "an operand of a node comparison must be at most one node", offset);
};

const nodeComparison =
  (op: "is" | "<<" | ">>", firstCode: Code, secondCode: Code, offset: number): Code =>
  (ctx) => {
    const firstXdmNode = optionalNode(firstCode(ctx), offset);
    const secondXdmNode = optionalNode(secondCode(ctx), offset);
    if (firstXdmNode === undefined || secondXdmNode === undefined) return empty;
    const compareDocumentOrderValue = compareDocumentOrder(firstXdmNode, secondXdmNode);
    return toBool(
      op === "is"
        ? compareDocumentOrderValue === 0
        : op === "<<"
          ? compareDocumentOrderValue < 0
          : compareDocumentOrderValue > 0,
    );
  };

const rangeBound = (state: Sequence, offset: number): bigint | undefined => {
  const atomicValue = optionalAtomic(state, "an operand of `to`", offset);
  if (atomicValue === undefined) return undefined;
  const value = castAtomic(atomicValue, AtomicTypes.integer, undefined, offset).value;
  return Predicate.isBigInt(value) &&
    (atomicValue.type === AtomicTypes.untypedAtomic ||
      derivesFrom(atomicValue.type, AtomicTypes.integer))
    ? value
    : raise(
        "XPTY0004",
        `an operand of \`to\` must be an xs:integer, not xs:${atomicValue.type.name}`,
        offset,
      );
};

/**
 * `a to b`, with a lazy form held as its bounds, so that a consumer that
 * doesn't need the items doesn't build them (`lazy.ts`).
 */
const range = (firstCode: Code, secondCode: Code, offset: number): Code =>
  withLazy(
    (ctx) => {
      const from = rangeBound(firstCode(ctx), offset);
      const to = rangeBound(secondCode(ctx), offset);
      return from === undefined || to === undefined ? empty : rangeArray(from, to, offset);
    },
    (ctx) => {
      const from = rangeBound(firstCode(ctx), offset);
      const to = rangeBound(secondCode(ctx), offset);
      return from === undefined || to === undefined ? empty : rangeOf(from, to);
    },
  );

/** An operand of `||` as a string: `""` for the empty sequence. */
const concatPart = (state: Sequence, offset: number): string => {
  const atomicValue = optionalAtomic(state, "an operand of `||`", offset);
  return atomicValue === undefined ? "" : atomicString(atomicValue);
};

const concatStrings =
  (firstCode: Code, secondCode: Code, offset: number): Code =>
  (ctx) => {
    return [
      AtomicValue.string(concatPart(firstCode(ctx), offset) + concatPart(secondCode(ctx), offset)),
    ];
  };

const nodesOnly = (state: Sequence, op: string, offset: number): ReadonlyArray<XdmNode> =>
  state.every(isNode) ? state : raise("XPTY0004", `the operands of ${op} must be nodes`, offset);

const setOperation =
  (op: "union" | "intersect" | "except", firstCode: Code, secondCode: Code, offset: number): Code =>
  (ctx) => {
    const firstXdmNodes = nodesOnly(firstCode(ctx), op, offset);
    const secondXdmNodes = nodesOnly(secondCode(ctx), op, offset);
    if (op === "union") return documentOrder([...firstXdmNodes, ...secondXdmNodes]);
    return combineNodes(
      documentOrder([...firstXdmNodes]),
      documentOrder([...secondXdmNodes]),
      op === "intersect",
    );
  };

const simpleMap =
  (left: Code, right: Code): Code =>
  (ctx) => {
    const items = left(ctx);
    const size = items.length;
    return gatherMap(items, (item, index) => right(ctx.focus(item, index + 1, size))).flat();
  };

const logical = (op: "and" | "or", firstCode: Code, secondCode: Code, offset: number): Code =>
  op === "and"
    ? (ctx) => toBool(ebv(firstCode(ctx), offset) && ebv(secondCode(ctx), offset))
    : (ctx) => toBool(ebv(firstCode(ctx), offset) || ebv(secondCode(ctx), offset));

const isArithOp = (op: BinaryOp): op is ArithOp =>
  op === "+" || op === "-" || op === "*" || op === "div" || op === "idiv" || op === "mod";

const isValueOp = (op: BinaryOp): op is ValueOp =>
  ["eq", "ne", "lt", "le", "gt", "ge"].includes(op);

/** A general comparison, in XPath 1.0 compatibility mode when the static context says so. */
const generalComparison = (
  op: ValueOp,
  firstCode: Code,
  secondCode: Code,
  scope: Scope,
  offset: number,
): Code => {
  const strings = defaultStrings(scope, offset);
  const compatible = scope.statics.context.xpath1Compatibility;
  if (!compatible && (Option.isSome(lazyOf(firstCode)) || Option.isSome(lazyOf(secondCode)))) {
    // A range is compared by its ends, never built.
    const left = asLazy(firstCode);
    const right = asLazy(secondCode);
    return (ctx) => {
      const tz = ctx.dyn.implicitTimezone;
      const firstHeld = left(ctx);
      const secondHeld = right(ctx);
      if (!isLazy(firstHeld) && !isLazy(secondHeld))
        return toBool(generalCompare(op, firstHeld, secondHeld, tz, offset, strings));
      return toBool(
        compareLazy(
          op,
          firstHeld,
          secondHeld,
          (valueOp, firstSequence, secondSequence) =>
            generalCompare(valueOp, firstSequence, secondSequence, tz, offset, strings),
          offset,
        ),
      );
    };
  }
  return compatible
    ? (ctx) =>
        toBool(
          generalCompareCompatible(
            op,
            firstCode(ctx),
            secondCode(ctx),
            ctx.dyn.implicitTimezone,
            offset,
            strings,
          ),
        )
    : (ctx) =>
        toBool(
          generalCompare(
            op,
            firstCode(ctx),
            secondCode(ctx),
            ctx.dyn.implicitTimezone,
            offset,
            strings,
          ),
        );
};

const binary = (entry: Extract<ExprT, { readonly _tag: "Binary" }>, scope: Scope): Code => {
  const firstExpr = compileExpr(entry.left, scope);
  const secondExpr = compileExpr(entry.right, scope);
  const { op, offset } = entry;
  const general = generalToValue(op);
  const compatible = scope.statics.context.xpath1Compatibility;
  if (general !== undefined)
    return generalComparison(general, firstExpr, secondExpr, scope, offset);
  if (isValueOp(op))
    return valueComparison(op, firstExpr, secondExpr, offset, defaultStrings(scope, offset));
  if (isArithOp(op) && compatible)
    return (ctx) =>
      arithmetic(
        op,
        numericOperand(firstExpr(ctx), offset),
        numericOperand(secondExpr(ctx), offset),
        ctx.dyn.implicitTimezone,
        offset,
      );
  if (isArithOp(op))
    return (ctx) =>
      arithmetic(op, firstExpr(ctx), secondExpr(ctx), ctx.dyn.implicitTimezone, offset);
  if (op === "and" || op === "or") return logical(op, firstExpr, secondExpr, offset);
  if (op === "is" || op === "<<" || op === ">>")
    return nodeComparison(op, firstExpr, secondExpr, offset);
  if (op === "union" || op === "intersect" || op === "except")
    return setOperation(op, firstExpr, secondExpr, offset);
  if (op === "to") return range(firstExpr, secondExpr, offset);
  if (op === "||") return concatStrings(firstExpr, secondExpr, offset);
  return simpleMap(firstExpr, secondExpr);
};

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

const seqTypeOf = (target: SequenceTypeT, scope: Scope): SeqType =>
  sequenceType(target, (eqName, nameKind) => resolve(scope, eqName, nameKind));

const optionalSeqType = (option: Option.Option<SequenceTypeT>, scope: Scope): SeqType =>
  Option.match(option, { onNone: () => anySequence, onSome: (item) => seqTypeOf(item, scope) });

/** What `cast as` and `castable as` target: an atomic type, `xs:numeric`, or a list type. */
type CastTarget =
  | { readonly kind: "atomic"; readonly type: AtomicType }
  | { readonly kind: "numeric" }
  | { readonly kind: "list"; readonly item: AtomicType };

/** The item type of a built-in list type. */
const listItem = (local: string): AtomicType | undefined =>
  local === "NMTOKENS"
    ? AtomicTypes.NMTOKEN
    : local === "IDREFS"
      ? AtomicTypes.IDREF
      : local === "ENTITIES"
        ? AtomicTypes.ENTITY
        : undefined;

const castTarget = (singleType: SingleType, scope: Scope): CastTarget => {
  const expandedName = resolve(scope, singleType.name, "type");
  const list = expandedName.uri === Namespaces.xs ? listItem(expandedName.local) : undefined;
  if (list !== undefined) return { kind: "list", item: list };
  if (expandedName.uri === Namespaces.xs && expandedName.local === "numeric")
    return { kind: "numeric" };
  return Option.match(atomicType(expandedName.uri, expandedName.local), {
    onNone: () =>
      raise(
        "XPST0080",
        `${expandedName.local} is not a type a value can be cast to`,
        singleType.name.offset,
      ),
    onSome: (type): CastTarget => ({ kind: "atomic", type }),
  });
};

const castOne = (
  atomicValue: AtomicValue,
  target: CastTarget,
  statics: Statics,
  offset: number,
): Sequence => {
  if (target.kind === "numeric")
    return [
      atomicValue.type.primitive === "double" ||
      atomicValue.type.primitive === "float" ||
      atomicValue.type.primitive === "decimal"
        ? atomicValue
        : castAtomic(atomicValue, AtomicTypes.double, statics.namespace, offset),
    ];
  if (target.kind === "atomic")
    return [castAtomic(atomicValue, target.type, statics.namespace, offset)];
  const tokens = atomicString(atomicValue)
    .split(/[ \t\r\n]+/)
    .filter((part) => part !== "");
  if (Array.isReadonlyArrayEmpty(tokens))
    return raise("FORG0001", "a list value cannot be empty", offset);
  return tokens.map((token) =>
    castAtomic(AtomicValue.string(token), target.item, statics.namespace, offset),
  );
};

/** The value of `cast as`. */
const castValue = (
  state: Sequence,
  singleType: SingleType,
  target: CastTarget,
  statics: Statics,
  offset: number,
): Sequence => {
  const atoms = unwrap(atomize(state), offset);
  const [atomicValue] = atoms;
  if (atomicValue === undefined)
    return singleType.optional
      ? empty
      : raise("XPTY0004", "an empty sequence cannot be cast", offset);
  if (atoms.length > 1)
    return raise("XPTY0004", "a sequence of more than one item cannot be cast", offset);
  return castOne(atomicValue, target, statics, offset);
};

const castAs = (entry: Extract<ExprT, { readonly _tag: "CastAs" }>, scope: Scope): Code => {
  const code = compileExpr(entry.expr, scope);
  const target = castTarget(entry.type, scope);
  const statics = staticsOf(scope);
  return (ctx) => castValue(code(ctx), entry.type, target, statics, entry.offset);
};

const castableAs = (entry: Extract<ExprT, { readonly _tag: "CastableAs" }>, scope: Scope): Code => {
  const code = compileExpr(entry.expr, scope);
  const target = castTarget(entry.type, scope);
  const statics = staticsOf(scope);
  return (ctx) => {
    const value = code(ctx);
    return toBool(
      orElse(() => (castValue(value, entry.type, target, statics, entry.offset), true), false),
    );
  };
};

const instanceOf = (entry: Extract<ExprT, { readonly _tag: "InstanceOf" }>, scope: Scope): Code => {
  const code = compileExpr(entry.expr, scope);
  const seqType = seqTypeOf(entry.type, scope);
  return (ctx) => toBool(sequenceMatches(seqType, code(ctx)));
};

const treatAs = (entry: Extract<ExprT, { readonly _tag: "TreatAs" }>, scope: Scope): Code => {
  const code = compileExpr(entry.expr, scope);
  const seqType = seqTypeOf(entry.type, scope);
  return (ctx) => {
    const codeResult = code(ctx);
    return sequenceMatches(seqType, codeResult)
      ? codeResult
      : raise("XPDY0050", "the value does not match the type of `treat as`", entry.offset);
  };
};

// -----------------------------------------------------------------------------
// Functions
// -----------------------------------------------------------------------------

/** Call a function declared in the prolog. */
const callUser = (
  userFunction: UserFunction,
  args: ReadonlyArray<Held>,
  dyn: Dynamic,
  offset: number,
): Sequence => {
  const frame: Array<Held> = [];
  userFunction.slots.forEach((slot, index) => {
    frame[slot] = coerceHeld(
      userFunction.signature.params[index] ?? anySequence,
      args[index] ?? empty,
      `argument ${index + 1} of ${userFunction.name.qualified}`,
      offset,
    );
  });
  const body =
    userFunction.body ?? raise("XPST0017", `${userFunction.name.qualified} has no body`, offset);
  return withCall(dyn, offset, () =>
    coerce(
      userFunction.signature.result,
      body(new Ctx(undefined, 0, 0, frame, dyn)),
      `the result of ${userFunction.name.qualified}`,
      offset,
    ),
  );
};

const qnameOf = (expandedName: ExpandedName, written: EQName): QName =>
  new QName({
    prefix: written.prefix,
    local: expandedName.local,
    namespace: expandedName.uri === "" ? Option.none() : Option.some(expandedName.uri),
  });

/** Call a built-in with arguments converted to its parameter types. */
const callBuiltin = (
  builtin: Builtin,
  args: ReadonlyArray<Sequence>,
  ctx: Ctx,
  statics: Statics,
  offset: number,
): Sequence =>
  builtin.spec.impl(
    args.map((arg, index) =>
      coerce(
        paramType(builtin, index),
        arg,
        `argument ${index + 1} of ${builtin.spec.name}`,
        offset,
      ),
    ),
    { ctx, offset, statics },
  );

/** A built-in called on arguments' values, converted as XPath 1.0 compatibility mode does when it is on. */
const builtinCall =
  (builtin: Builtin, compatible: boolean, statics: Statics, offset: number) =>
  (values: ReadonlyArray<Sequence>, ctx: Ctx): Sequence =>
    callBuiltin(
      builtin,
      compatible
        ? values.map((value, index) => compatibleArgument(paramType(builtin, index), value, offset))
        : values,
      ctx,
      statics,
      offset,
    );

/** A number argument of a built-in (`fn:subsequence`'s positions), converted to its parameter type. */
const numberArgument = (
  builtin: Builtin,
  index: number,
  value: Sequence,
  compatible: boolean,
  offset: number,
): number => {
  const seqType = paramType(builtin, index);
  const currentValue = compatible ? compatibleArgument(seqType, value, offset) : value;
  return toNumber(
    atomOf(coerce(seqType, currentValue, `argument ${index + 1} of ${builtin.spec.name}`, offset)),
  );
};

/** A call of a built-in on a sequence held lazily, as {@link lazyCall} specialises it. */
interface LazyCall {
  readonly b: Builtin;
  /** The first argument's lazy form. */
  readonly seq: LazyCode;
  /** The other arguments' codes. */
  readonly rest: ReadonlyArray<Code>;
  readonly compatible: boolean;
  /** Run the built-in itself on the arguments' values. */
  readonly call: (values: ReadonlyArray<Sequence>, ctx: Ctx) => Sequence;
  readonly offset: number;
}

const sumCall =
  ({ seq, rest, call, offset }: LazyCall): Code =>
  (ctx) => {
    const held = seq(ctx);
    return Option.match(rangeSum(held), {
      onNone: () => call([toArray(held, offset), ...rest.map((code) => code(ctx))], ctx),
      onSome: (total) => [AtomicValue.integer(total)],
    });
  };

const avgCall =
  ({ seq, call, offset }: LazyCall): Code =>
  (ctx) => {
    const held = seq(ctx);
    return Option.match(rangeSum(held), {
      onNone: () => call([toArray(held, offset)], ctx),
      onSome: (total) =>
        arithmetic(
          "div",
          [AtomicValue.integer(total)],
          [AtomicValue.integer(heldSize(held))],
          ctx.dyn.implicitTimezone,
          offset,
        ),
    });
  };

const subsequenceCall = ({ b: builtin, seq, rest, compatible, offset }: LazyCall): Code =>
  lazyCode((ctx) => subsequence(builtin, seq(ctx), rest, ctx, compatible, offset), offset);

/** The built-ins (`fn:` local name and arity) that work on a lazily held sequence without building it. */
const lazyBuiltins = {
  "count#1":
    ({ seq }) =>
    (ctx) => [AtomicValue.integer(heldSize(seq(ctx)))],
  "empty#1":
    ({ seq }) =>
    (ctx) =>
      toBool(heldSize(seq(ctx)) === 0n),
  "exists#1":
    ({ seq }) =>
    (ctx) =>
      toBool(heldSize(seq(ctx)) > 0n),
  "head#1":
    ({ seq }) =>
    (ctx) =>
      Array.fromOption(itemAt(seq(ctx), 0n)),
  "tail#1": ({ seq, offset }) =>
    lazyCode((ctx) => {
      const held = seq(ctx);
      return sliceOf(held, 1n, heldSize(held));
    }, offset),
  "reverse#1": ({ seq, offset }) => lazyCode((ctx) => reversedOf(seq(ctx)), offset),
  "subsequence#2": subsequenceCall,
  "subsequence#3": subsequenceCall,
  "sum#1": sumCall,
  "sum#2": sumCall,
  "avg#1": avgCall,
} satisfies Readonly<Record<string, (c: LazyCall) => Code>>;

const isLazyBuiltin = (key: string): key is keyof typeof lazyBuiltins =>
  Object.hasOwn(lazyBuiltins, key);

/**
 * A call of `fn:count`, `fn:empty`, `fn:exists`, `fn:head`, `fn:tail`,
 * `fn:reverse`, `fn:subsequence`, `fn:sum` or `fn:avg` on a sequence held
 * lazily (a range, say: `lazy.ts`), evaluated without building its items;
 * `None` for any other call. `fn:sum` and `fn:avg` of items that are not
 * all ranges build them and call the built-in itself.
 */
const lazyCall = (
  builtin: Builtin,
  codes: ReadonlyArray<Code>,
  compatible: boolean,
  statics: Statics,
  offset: number,
): Option.Option<Code> => {
  const [first, ...rest] = codes;
  if (first === undefined || builtin.uri !== Namespaces.fn) return Option.none();
  const key = `${builtin.local}#${codes.length}`;
  if (!isLazyBuiltin(key)) return Option.none();
  const special: (c: LazyCall) => Code = lazyBuiltins[key];
  return Option.map(lazyOf(first), (seq) =>
    special({
      b: builtin,
      seq,
      rest,
      compatible,
      call: builtinCall(builtin, compatible, statics, offset),
      offset,
    }),
  );
};

/** `fn:subsequence` of a lazily held sequence (F&O 3.1 §14.1.10), as `positions` in `core.ts` takes it. */
const subsequence = (
  builtin: Builtin,
  held: Held,
  positionArgs: ReadonlyArray<Code>,
  ctx: Ctx,
  compatible: boolean,
  offset: number,
): Held => {
  const [start, length] = positionArgs.map((positionArg, index) =>
    numberArgument(builtin, index + 1, positionArg(ctx), compatible, offset),
  );
  const from = Math.round(start ?? Number.NaN);
  const to = length === undefined ? undefined : from + Math.round(length);
  if (Number.isNaN(from) || (to !== undefined && Number.isNaN(to))) return empty;
  const size = heldSize(held);
  return sliceOf(held, boundIndex(from, size), to === undefined ? size : boundIndex(to, size));
};

/** What a function name and arity denote: a declared function, a built-in, or a constructor function. */
type Target =
  | { readonly kind: "user"; readonly f: UserFunction }
  | { readonly kind: "builtin"; readonly b: Builtin }
  | { readonly kind: "constructor"; readonly target: CastTarget; readonly type: SingleType };

const findFunction = (scope: Scope, name: EQName, arity: number, offset: number): Target => {
  const expandedName = resolve(scope, name, "function");
  const user = scope.program.functionOf(clark(expandedName), arity);
  if (user !== undefined) return { kind: "user", f: user };
  if (expandedName.uri === Namespaces.xs && arity === 1) {
    const type: SingleType = {
      name: { ...name, uri: Option.some(Namespaces.xs), prefix: Option.none() },
      optional: true,
    };
    return { kind: "constructor", target: castTarget(type, scope), type };
  }
  const builtin = lookupBuiltin(expandedName.uri, expandedName.local, arity);
  if (Option.isSome(builtin)) return { kind: "builtin", b: builtin.value };
  if (Option.exists(builtinArities(clark(expandedName)), (arities) => accepts(arities, arity)))
    return notImplemented(`the function ${name.local}#${arity}`, offset);
  return raise("XPST0017", `there is no function ${clark(expandedName)}#${arity}`, offset);
};

/** The signature of what a function name denotes, at an arity (a variadic built-in's last parameter repeats). */
const targetSignature = (target: Target, arity: number): Signature => {
  if (target.kind === "user") return target.f.signature;
  if (target.kind === "builtin")
    return {
      params: globalThis.Array.from({ length: arity }, (_, index) => paramType(target.b, index)),
      result: target.b.signature.result,
    };
  return {
    params: [
      {
        item: { kind: "atomic", type: AtomicTypes.anyAtomicType },
        min: 0,
        max: 1,
        text: "xs:anyAtomicType?",
      },
    ],
    result: anySequence,
  };
};

/** Run what a function name denotes on arguments. */
const invokeTarget = (
  target: Target,
  args: ReadonlyArray<Sequence>,
  ctx: Ctx,
  statics: Statics,
  offset: number,
): Sequence => {
  if (target.kind === "user") return callUser(target.f, args, ctx.dyn, offset);
  if (target.kind === "builtin") return callBuiltin(target.b, args, ctx, statics, offset);
  return castValue(args[0] ?? empty, target.type, target.target, statics, offset);
};

const isPlaceholder = (entry: ExprT): boolean => Expr.$is("Placeholder")(entry);

/**
 * A function item that calls `call` with the placeholders filled by its
 * arguments. It is anonymous whatever it partially applies (XPath 3.1
 * §3.1.5.2), so `fn:function-name` of it is the empty sequence.
 */
const partial = (
  signature: Signature,
  args: ReadonlyArray<Code | undefined>,
  ctx: Ctx,
  call: (full: ReadonlyArray<Sequence>) => Sequence,
): Closure => {
  const fixed = args.map((arg) => (arg === undefined ? undefined : arg(ctx)));
  const holes = fixed.flatMap((value, index) => (value === undefined ? [index] : []));
  const sig: Signature = {
    params: holes.map((hole) => signature.params[hole] ?? anySequence),
    result: signature.result,
  };
  return new Closure(Option.none(), sig, (given) => {
    const full = fixed.map((value, index) => value ?? given[holes.indexOf(index)] ?? empty);
    return call(full);
  });
};

/** A call's arguments compiled: `undefined` for each `?` placeholder, and the codes when there is none. */
interface Args {
  readonly all: ReadonlyArray<Code | undefined>;
  readonly codes: ReadonlyArray<Code> | undefined;
}

const compileArgs = (argExprs: ReadonlyArray<ExprT>, scope: Scope): Args => {
  const all = argExprs.map((argExpr) =>
    isPlaceholder(argExpr) ? undefined : compileExpr(argExpr, scope),
  );
  const codes = all.filter(Predicate.isNotUndefined);
  return { all, codes: codes.length === all.length ? codes : undefined };
};

const functionCall = (
  name: EQName,
  argExprs: ReadonlyArray<ExprT>,
  offset: number,
  scope: Scope,
): Code => {
  const target = findFunction(scope, name, argExprs.length, offset);
  const statics = functionStatics(scope);
  const { all, codes } = compileArgs(argExprs, scope);
  if (codes === undefined) {
    const sig = targetSignature(target, argExprs.length);
    return (ctx) => [
      partial(sig, all, ctx, (full) => invokeTarget(target, full, ctx, statics, offset)),
    ];
  }
  if (target.kind === "builtin") {
    const special = lazyCall(
      target.b,
      codes,
      scope.statics.context.xpath1Compatibility,
      statics,
      offset,
    );
    if (Option.isSome(special)) return special.value;
  }
  if (target.kind === "user") {
    const args = codes.map(asLazy);
    return (ctx) =>
      callUser(
        target.f,
        args.map((arg) => arg(ctx)),
        ctx.dyn,
        offset,
      );
  }
  if (target.kind === "builtin" && scope.statics.context.xpath1Compatibility) {
    const targetB = target.b;
    return (ctx) =>
      callBuiltin(
        targetB,
        codes.map((code, index) =>
          compatibleArgument(paramType(targetB, index), code(ctx), offset),
        ),
        ctx,
        statics,
        offset,
      );
  }
  return (ctx) =>
    invokeTarget(
      target,
      codes.map((code) => code(ctx)),
      ctx,
      statics,
      offset,
    );
};

/** The largest arity a function reference may have (`fn:concat#n`): an implementation limit. */
const MAX_ARITY = 65_536;

const namedFunctionRef = (
  entry: Extract<ExprT, { readonly _tag: "NamedFunctionRef" }>,
  scope: Scope,
): Code => {
  if (entry.arity > MAX_ARITY)
    return raise(
      "XPDY0130",
      `a function reference of arity ${entry.arity} is too large`,
      entry.offset,
    );
  const target = findFunction(scope, entry.name, entry.arity, entry.offset);
  const statics = functionStatics(scope);
  const qname = qnameOf(resolve(scope, entry.name, "function"), entry.name);
  const sig = targetSignature(target, entry.arity);
  return (ctx) => [
    new Closure(Option.some(qname), sig, (args) =>
      invokeTarget(target, args, ctx, statics, entry.offset),
    ),
  ];
};

/**
 * The function item a name and arity denote in `scope`, made in `ctx`, as
 * `fn:function-lookup` finds it: `None` when the name and arity denote no
 * function (or a constructor of an unknown or abstract type).
 */
const lookupFunction = (
  scope: Scope,
  name: QName,
  arity: number,
  ctx: Ctx,
  offset: number,
): Option.Option<Closure> => {
  if (arity < 0 || arity > MAX_ARITY) return Option.none();
  const written: EQName = {
    prefix: name.prefix,
    local: name.local,
    uri: Option.orElseSome(name.namespace, () => ""),
    offset,
  };
  const statics = functionStatics(scope);
  return catching(
    () => {
      const target = findFunction(scope, written, arity, offset);
      const sig = targetSignature(target, arity);
      return Option.some(
        new Closure(Option.some(name), sig, (args) =>
          invokeTarget(target, args, ctx, statics, offset),
        ),
      );
    },
    (error) =>
      ["XPST0017", "XPST0051", "XPST0080", "XQST0052"].includes(error.code.local) &&
      Option.contains(error.code.namespace, Namespaces.err)
        ? Option.none()
        : raiseError(error),
  );
};

/** The static context built-ins are called in: {@link staticsOf}, and `fn:function-lookup`'s view of the functions in scope. */
const functionStatics = (scope: Scope): Statics => ({
  ...staticsOf(scope),
  lookup: (name, arity, ctx, offset) => lookupFunction(scope, name, arity, ctx, offset),
});

/** The parameter slots and signature of a function's parameters, bound in `scope`. */
const bindParams = (
  params: ReadonlyArray<Param>,
  scope: Scope,
): readonly [Scope, ReadonlyArray<number>, ReadonlyArray<SeqType>] =>
  params.reduce<readonly [Scope, ReadonlyArray<number>, ReadonlyArray<SeqType>]>(
    ([state, slots, types], param) => {
      const seqType = optionalSeqType(param.type, state);
      const [next, slot] = bindLocal(state, param.name);
      return [next, [...slots, slot], [...types, seqType]];
    },
    [scope, [], []],
  );

const inlineFunction = (
  entry: Extract<ExprT, { readonly _tag: "InlineFunction" }>,
  scope: Scope,
): Code => {
  const layout = new Layout(scope.layout);
  const [inner, slots, types] = bindParams(entry.params, { ...scope, layout });
  const sig: Signature = { params: types, result: optionalSeqType(entry.returnType, scope) };
  const body = compileExpr(entry.body, inner);
  return (ctx) => {
    const captured = layout.captures.map((capture) => ctx.frame[capture.from] ?? empty);
    const dyn = ctx.dyn;
    return [
      new Closure(Option.none(), sig, (args) => {
        const frame: Array<Held> = [];
        layout.captures.forEach((capture, index) => {
          frame[capture.to] = captured[index] ?? empty;
        });
        slots.forEach((slot, index) => {
          frame[slot] = coerce(
            sig.params[index] ?? anySequence,
            args[index] ?? empty,
            `argument ${index + 1}`,
            entry.offset,
          );
        });
        return withCall(dyn, entry.offset, () =>
          coerce(
            sig.result,
            body(new Ctx(undefined, 0, 0, frame, dyn)),
            "the result",
            entry.offset,
          ),
        );
      }),
    ];
  };
};

const theFunction = (
  state: Sequence,
  arity: number,
  offset: number,
): FunctionItem | MapItem | ArrayItem => {
  const [item] = state;
  if (state.length !== 1 || item === undefined || !isCallable(item))
    return raise("XPTY0004", "a dynamic call needs a single function item", offset);
  if (arityOf(item) !== arity)
    return raise("XPTY0004", `the function takes ${arityOf(item)} arguments, not ${arity}`, offset);
  return item;
};

const dynamicCall = (
  fn: ExprT,
  argExprs: ReadonlyArray<ExprT>,
  offset: number,
  scope: Scope,
): Code => {
  const expr = compileExpr(fn, scope);
  const { all, codes } = compileArgs(argExprs, scope);
  if (codes === undefined)
    return (ctx) => {
      const item = theFunction(expr(ctx), all.length, offset);
      return [partial(signatureOf(item), all, ctx, (full) => callFunction(item, full, offset))];
    };
  return (ctx) => {
    const item = theFunction(expr(ctx), codes.length, offset);
    const values = codes.map((code) => code(ctx));
    return callFunction(item, values, offset);
  };
};

// -----------------------------------------------------------------------------
// Maps, arrays and lookup
// -----------------------------------------------------------------------------

const mapConstructor = (value: Extract<ExprT, { readonly _tag: "Map" }>, scope: Scope): Code => {
  const entries = value.entries.map(
    (entry) => [compileExpr(entry.key, scope), compileExpr(entry.value, scope)] as const,
  );
  return (ctx) => [
    entries.reduce((map, [code, innerValue]) => {
      const key = singleAtomic(code(ctx), "a map key", value.offset);
      return map.has(key)
        ? raise(
            "XQDY0137",
            `the map constructor has the key ${atomicString(key)} twice`,
            value.offset,
          )
        : map.set(key, innerValue(ctx));
    }, MapItem.empty),
  ];
};

const lookupIn = (
  item: Item,
  keys: ReadonlyArray<AtomicValue> | undefined,
  offset: number,
): Sequence => {
  if (item instanceof MapItem)
    return keys === undefined
      ? item.toEntries().flatMap(([, value]) => value)
      : keys.flatMap((key) => Option.getOrElse(item.get(key), () => empty));
  if (item instanceof ArrayItem)
    return keys === undefined
      ? item.members.flat()
      : // The key is converted as an argument of `array:get` is: an untyped one is cast to xs:integer.
        keys.flatMap((key) =>
          arrayMember(
            item,
            key.type === AtomicTypes.untypedAtomic
              ? castAtomic(key, AtomicTypes.integer, undefined, offset)
              : key,
            offset,
          ),
        );
  return raise("XPTY0004", "a lookup needs a map or an array", offset);
};

/** The keys a key specifier selects, `undefined` for `*`. */
const keyCode = (
  key: KeySpecifierT,
  scope: Scope,
  offset: number,
): ((ctx: Ctx) => ReadonlyArray<AtomicValue> | undefined) =>
  KeySpecifier.$match(key, {
    Wildcard: () => () => undefined,
    Name: ({ name }) => {
      const atomicValues = [AtomicValue.string(name)];
      return () => atomicValues;
    },
    Integer: ({ value }) => {
      const atomicValues = [AtomicValue.integer(BigInt(value))];
      return () => atomicValues;
    },
    Expr: ({ expr }) => {
      const code = compileExpr(expr, scope);
      return (ctx: Ctx) => unwrap(atomize(code(ctx)), offset);
    },
  });

const lookup = (base: Code, key: KeySpecifierT, offset: number, scope: Scope): Code => {
  const keys = keyCode(key, scope, offset);
  return (ctx) => {
    const items = base(ctx);
    const ks = keys(ctx);
    return items.flatMap((item) => lookupIn(item, ks, offset));
  };
};

// -----------------------------------------------------------------------------
// Conditionals, quantifiers, FLWOR, switch, typeswitch, try
// -----------------------------------------------------------------------------

const ifExpr = (entry: Extract<ExprT, { readonly _tag: "If" }>, scope: Scope): Code => {
  const firstExpr = compileExpr(entry.condition, scope);
  const secondExpr = compileExpr(entry.thenBranch, scope);
  const thirdExpr = compileExpr(entry.elseBranch, scope);
  return (ctx) => (ebv(firstExpr(ctx), entry.offset) ? secondExpr(ctx) : thirdExpr(ctx));
};

const quantified = (entry: Extract<ExprT, { readonly _tag: "Quantified" }>, scope: Scope): Code => {
  const [inner, bound] = entry.bindings.reduce<readonly [Scope, ReadonlyArray<Bound>]>(
    ([state, bs], binding) => {
      const [next, item] = bindFor(binding, state, compileExpr);
      return [next, [...bs, item]];
    },
    [scope, []],
  );
  const test = compileExpr(entry.satisfies, inner);
  // Whether `each` holds for every item (`every`) or some item (`some`) of a
  // binding's sequence; a range is iterated, never built.
  const holds = (items: Held, each: (item: Item) => boolean): boolean =>
    entry.every ? iterate(items, each) : !iterate(items, (item) => !each(item));
  const run = (ctx: Ctx, index: number): boolean => {
    const boundEntry = bound[index];
    if (boundEntry === undefined) return ebv(test(ctx), entry.offset);
    return holds(boundEntry.items(ctx), (item) => {
      ctx.frame[boundEntry.slot] = checkType(boundEntry.type, [item], entry.offset);
      return run(ctx, index + 1);
    });
  };
  return (ctx) => toBool(run(ctx, 0));
};

const integerValue = (count: number): Sequence => [AtomicValue.integer(BigInt(count))];

const switchExpr = (entry: Extract<ExprT, { readonly _tag: "Switch" }>, scope: Scope): Code => {
  const operand = compileExpr(entry.operand, scope);
  const cases = entry.cases.map((switchCase) => ({
    operands: switchCase.operands.map((options) => compileExpr(options, scope)),
    result: compileExpr(switchCase.result, scope),
  }));
  const fallback = compileExpr(entry.default, scope);
  const strings = defaultStrings(scope, entry.offset);
  return (ctx) => {
    const atomicValue = optionalAtomic(operand(ctx), "the switch operand", entry.offset);
    const same = (code: Code) => {
      const optionalAtomicResult = optionalAtomic(code(ctx), "a switch case", entry.offset);
      return atomicValue === undefined || optionalAtomicResult === undefined
        ? atomicValue === optionalAtomicResult
        : atomicDeepEqual(atomicValue, optionalAtomicResult, ctx.dyn.implicitTimezone, strings);
    };
    const hit = cases.find((current) => current.operands.some(same));
    return hit === undefined ? fallback(ctx) : hit.result(ctx);
  };
};

const typeswitch = (entry: Extract<ExprT, { readonly _tag: "Typeswitch" }>, scope: Scope): Code => {
  const operand = compileExpr(entry.operand, scope);
  const branch = (variable: Option.Option<EQName>, result: ExprT) => {
    const [inner, slot] = Option.match(variable, {
      onNone: (): readonly [Scope, number | undefined] => [scope, undefined],
      onSome: (eqName) => bindLocal(scope, eqName),
    });
    return { slot, code: compileExpr(result, inner) };
  };
  const cases = entry.cases.map((typeswitchCase) => ({
    types: typeswitchCase.types.map((type) => seqTypeOf(type, scope)),
    ...branch(typeswitchCase.variable, typeswitchCase.result),
  }));
  const fallback = branch(entry.defaultVariable, entry.default);
  return (ctx) => {
    const operandResult = operand(ctx);
    const hit =
      cases.find((current) => current.types.some((type) => sequenceMatches(type, operandResult))) ??
      fallback;
    if (hit.slot !== undefined) ctx.frame[hit.slot] = operandResult;
    return hit.code(ctx);
  };
};

const errorTest = (
  target: Parameters<typeof NodeTest.$match>[0],
  scope: Scope,
): ((code: QName) => boolean) =>
  NodeTest.$match(target, {
    Name: ({ name }) => {
      const expandedName = resolve(scope, name, "other");
      return (code: QName) =>
        code.local === expandedName.local && (uriOf(code) ?? "") === expandedName.uri;
    },
    Wildcard: ({ wildcard }) => {
      const local = Option.getOrUndefined(wildcard.local);
      const uri = Option.getOrUndefined(
        Option.orElse(wildcard.uri, () =>
          Option.map(
            wildcard.prefix,
            (path) =>
              resolve(
                scope,
                {
                  prefix: Option.some(path),
                  local: "x",
                  uri: Option.none(),
                  offset: wildcard.offset,
                },
                "other",
              ).uri,
          ),
        ),
      );
      return (code: QName) =>
        (local === undefined || code.local === local) &&
        (uri === undefined || (uriOf(code) ?? "") === uri);
    },
    Kind: () => () => false,
  });

const errVariables = [
  "code",
  "description",
  "value",
  "module",
  "line-number",
  "column-number",
  "additional",
];

const tryCatch = (entry: Extract<ExprT, { readonly _tag: "TryCatch" }>, scope: Scope): Code => {
  const body = compileExpr(entry.body, scope);
  const catches = entry.catches.map((catchClause) => {
    const [inner, slots] = errVariables.reduce<readonly [Scope, ReadonlyArray<number>]>(
      ([state, acc], local) => {
        const [next, slot] = bindExpanded(state, { uri: Namespaces.err, local });
        return [next, [...acc, slot]];
      },
      [scope, []],
    );
    return {
      tests: catchClause.tests.map((test) => errorTest(test, scope)),
      slots,
      code: compileExpr(catchClause.body, inner),
    };
  });
  return (ctx) =>
    catching(
      () => body(ctx),
      (error) => {
        const hit = catches.find((current) => current.tests.some((test) => test(error.code)));
        if (hit === undefined) throw error;
        const values: ReadonlyArray<Sequence> = [
          [AtomicValue.qname(error.code)],
          [AtomicValue.string(error.description)],
          error.value ?? empty,
          empty,
          empty,
          error.offset === undefined ? empty : integerValue(error.offset),
          empty,
        ];
        hit.slots.forEach((slot, index) => {
          ctx.frame[slot] = values[index] ?? empty;
        });
        return hit.code(ctx);
      },
    );
};

const stringConstructor = (
  entry: Extract<ExprT, { readonly _tag: "StringConstructor" }>,
  scope: Scope,
): Code => {
  const parts = entry.parts.map((part): Code | string =>
    Expr.$is("StringLiteral")(part) ? part.value : compileExpr(part, scope),
  );
  return (ctx) => [
    AtomicValue.string(
      parts
        .map((part) =>
          Predicate.isString(part)
            ? part
            : unwrap(atomize(part(ctx)), entry.offset)
                .map(atomicString)
                .join(" "),
        )
        .join(""),
    ),
  ];
};

// -----------------------------------------------------------------------------
// The dispatch
// -----------------------------------------------------------------------------

/** Compile an expression in a scope. */
const compileExpr = (entry: ExprT, scope: Scope): Code =>
  Expr.$match(entry, {
    IntegerLiteral: ({ value }) => constant([AtomicValue.integer(BigInt(value))]),
    DecimalLiteral: ({ value, offset }) => constant([decimalLiteral(value, offset)]),
    DoubleLiteral: ({ value }) => constant([AtomicValue.double(Number(value))]),
    StringLiteral: ({ value }) => constant([AtomicValue.string(value)]),
    VarRef: (value) => varRef(value, scope),
    ContextItem:
      ({ offset }) =>
      (ctx: Ctx) => [contextItem(ctx, offset)],
    Sequence: ({ items }) => sequence(items.map((item) => compileExpr(item, scope))),
    Placeholder: ({ offset }) =>
      raise("XPST0003", "an argument placeholder outside a function call", offset),
    FunctionCall: ({ name, args, offset }) => functionCall(name, args, offset, scope),
    NamedFunctionRef: (result) => namedFunctionRef(result, scope),
    InlineFunction: (node) => inlineFunction(node, scope),
    DynamicCall: (current) => dynamicCall(current.function, current.args, current.offset, scope),
    Filter: (filter) => filterCode(filter, scope, compileExpr),
    Lookup: ({ base, key, offset }) => lookup(compileExpr(base, scope), key, offset, scope),
    UnaryLookup: ({ key, offset }) =>
      lookup((ctx: Ctx) => [contextItem(ctx, offset)], key, offset, scope),
    Map: (match) => mapConstructor(match, scope),
    SquareArray: ({ members }) => {
      const codes = members.map((member) => compileExpr(member, scope));
      return (ctx: Ctx) => [new ArrayItem(codes.map((code) => code(ctx)))];
    },
    CurlyArray: ({ body }) => {
      const code = compileExpr(body, scope);
      return (ctx: Ctx) => [new ArrayItem(code(ctx).map((item) => [item]))];
    },
    Path: (path) => pathCode(path, scope, compileExpr),
    AxisStep: (axisStep) => axisStepCode(axisStep, scope, compileExpr),
    Binary: (other) => binary(other, scope),
    Unary: ({ op, operand, offset }) => {
      const code = compileExpr(operand, scope);
      return scope.statics.context.xpath1Compatibility
        ? (ctx: Ctx) => unary(op, numericOperand(code(ctx), offset), offset)
        : (ctx: Ctx) => unary(op, code(ctx), offset);
    },
    InstanceOf: (item) => instanceOf(item, scope),
    TreatAs: (item) => treatAs(item, scope),
    CastableAs: (item) => castableAs(item, scope),
    CastAs: (item) => castAs(item, scope),
    ArrowCall: ({ base, name, args, offset }) => functionCall(name, [base, ...args], offset, scope),
    ArrowDynamic: (arrowDynamic) =>
      dynamicCall(
        arrowDynamic.function,
        [arrowDynamic.base, ...arrowDynamic.args],
        arrowDynamic.offset,
        scope,
      ),
    If: (item) => ifExpr(item, scope),
    Quantified: (query) => quantified(query, scope),
    Flwor: (node) => flwor(node, scope, compileExpr),
    Switch: (state) => switchExpr(state, scope),
    Typeswitch: (target) => typeswitch(target, scope),
    TryCatch: (target) => tryCatch(target, scope),
    Validate: ({ offset }) => raise("XQST0075", "schema validation is not supported", offset),
    Extension: ({ body, offset }) =>
      Option.match(body, {
        onNone: () =>
          raise("XQST0079", "no pragma is supported and the extension has no body", offset),
        onSome: (other) => compileExpr(other, scope),
      }),
    Ordering: ({ body }) => compileExpr(body, scope),
    StringConstructor: (state) => stringConstructor(state, scope),
    DirElement: (item) => dirElement(item, scope, compileExpr),
    DirText: ({ value }) => constant([XdmNode.fromText(value)]),
    DirComment: (item) => dirComment(item, scope),
    DirPI: (item) => dirPI(item, scope),
    CompDocument: (item) => compDocument(item, scope, compileExpr),
    CompElement: (item) => compElement(item, scope, compileExpr),
    CompAttribute: (item) => compAttribute(item, scope, compileExpr),
    CompNamespace: (item) => compNamespace(item, scope, compileExpr),
    CompText: (item) => compText(item, scope, compileExpr),
    CompComment: (item) => compComment(item, scope, compileExpr),
    CompPI: (item) => compPI(item, scope, compileExpr),
  });

// -----------------------------------------------------------------------------
// Programs: the prolog and the body
// -----------------------------------------------------------------------------

/** A compiled query, ready to run against a dynamic context. */
export interface Compiled {
  /** The query body's code; it runs with the context item as its focus. */
  readonly body: Code;
  readonly layout: Layout;
  readonly program: Program;
  /** The context item's declared default, from `declare context item`. */
  readonly contextDefault: Code | undefined;
  /**
   * The context item's declared types (each exactly one item), from the
   * `declare context item` of the main module and of every library module
   * it imports: the context item must match them all.
   */
  readonly contextTypes: ReadonlyArray<SeqType>;
}

const declaredFunction = (
  data: Extract<DeclT, { readonly _tag: "Function" }>,
  scope: Scope,
): UserFunction => {
  const expandedName = resolve(scope, data.name, "function");
  const layout = new Layout(undefined);
  const [, slots, types] = bindParams(data.params, { ...scope, layout });
  return {
    name: qnameOf(expandedName, data.name),
    signature: { params: types, result: optionalSeqType(data.returnType, scope) },
    layout,
    slots,
    body: undefined,
  };
};

const global = (name: string, external: boolean, type: SeqType | undefined): GlobalVar => ({
  clark: name,
  external,
  type,
  layout: new Layout(undefined),
  init: undefined,
});

const declareGlobals = (
  decls: ReadonlyArray<DeclT>,
  scope: Scope,
  externals: ReadonlyArray<string>,
): void => {
  const { program } = scope;
  externals.forEach((name) => program.declareGlobal(global(name, true, undefined)));
  decls.forEach((decl) => {
    if (Decl.$is("Variable")(decl)) {
      const type = Option.getOrUndefined(
        Option.map(decl.type, (target) => seqTypeOf(target, scope)),
      );
      program.declareGlobal(
        global(clark(resolve(scope, decl.name, "variable")), decl.external, type),
      );
    }
    if (Decl.$is("Function")(decl))
      program.declareFunction(
        clark(resolve(scope, decl.name, "function")),
        declaredFunction(decl, scope),
      );
    if (Decl.$is("SchemaImport")(decl))
      raise("XQST0009", "schema import is not supported", decl.offset);
  });
};

/** Compile a global variable's initializer, in a frame layout of its own. */
const compileGlobal = (
  variable: Extract<DeclT, { readonly _tag: "Variable" }>,
  scope: Scope,
): void => {
  const index = scope.program.globalIndex(clark(resolve(scope, variable.name, "variable")));
  const currentUndefined = index === undefined ? undefined : scope.program.globals[index];
  if (currentUndefined !== undefined)
    currentUndefined.init = Option.getOrUndefined(
      Option.map(variable.value, (value) =>
        compileExpr(value, { ...scope, layout: currentUndefined.layout }),
      ),
    );
};

/** Compile a declared function's body, now that every declaration's signature is known. */
const compileFunction = (
  data: Extract<DeclT, { readonly _tag: "Function" }>,
  scope: Scope,
): void => {
  const userFunction = scope.program.functionOf(
    clark(resolve(scope, data.name, "function")),
    data.params.length,
  );
  if (userFunction !== undefined)
    userFunction.body = Option.match(data.body, {
      onNone: () => () =>
        notImplemented(`the external function ${userFunction.name.qualified}`, data.offset),
      onSome: (other) => compileExpr(other, withParams(data, userFunction, scope)),
    });
};

/** Compile the prolog's initializers and function bodies; the context item's default, if it declares one. */
const compileBodies = (decls: ReadonlyArray<DeclT>, scope: Scope): Code | undefined =>
  decls.reduce<Code | undefined>((contextDefault, decl) => {
    if (Decl.$is("Variable")(decl)) compileGlobal(decl, scope);
    if (Decl.$is("Function")(decl)) compileFunction(decl, scope);
    if (Decl.$is("ContextItem")(decl))
      return Option.getOrUndefined(Option.map(decl.value, (value) => compileExpr(value, scope)));
    return contextDefault;
  }, undefined);

/** The type a prolog's `declare context item` gives the context item: none, or one. */
const contextTypesOf = (decls: ReadonlyArray<DeclT>, scope: Scope): ReadonlyArray<SeqType> =>
  decls.flatMap((decl) =>
    Decl.$is("ContextItem")(decl)
      ? [
          Option.match(decl.type, {
            onNone: () => anySingleItem,
            onSome: (itemType) =>
              singleItemType(itemType, (eqName, nameKind) => resolve(scope, eqName, nameKind)),
          }),
        ]
      : [],
  );

/** The scope of a declared function's body: its parameters bound to its own slots. */
const withParams = (
  data: Extract<DeclT, { readonly _tag: "Function" }>,
  userFunction: UserFunction,
  scope: Scope,
): Scope => ({
  ...scope,
  layout: userFunction.layout,
  vars: data.params.reduce(
    (vars, param, index) =>
      HashMap.set(vars, clark(resolve(scope, param.name, "variable")), {
        kind: "local",
        binding: { layout: userFunction.layout, slot: userFunction.slots[index] ?? 0 },
      }),
    scope.vars,
  ),
});

/** Compile a query: its prolog's globals and functions, and its body. */
export const compileQuery = (query: Query, externals: ReadonlyArray<string>): Compiled => {
  const program = new Program();
  const layout = new Layout(undefined);
  const scope: Scope = { statics: scopeOf(query.context), vars: HashMap.empty(), layout, program };
  if (query.language === "XPath") {
    declareGlobals([], scope, externals);
    return {
      body: compileExpr(query.expr, scope),
      layout,
      program,
      contextDefault: undefined,
      contextTypes: [],
    };
  }
  // Every library module's globals and functions go in the one program, so
  // modules (even ones that import each other) reach each other's by name.
  const libraries = query.libraries.map((library): readonly [ReadonlyArray<DeclT>, Scope] => [
    library.module.prolog,
    {
      statics: scopeOf(library.context),
      vars: HashMap.empty(),
      layout: new Layout(undefined),
      program,
    },
  ]);
  return Module.$match(query.module, {
    Library: (library) => notImplemented("evaluating a library module", library.offset),
    Main: (main) => {
      // The host's variables first: a module's declaration of one replaces it.
      declareGlobals([], scope, externals);
      libraries.forEach(([decls, state]) => declareGlobals(decls, state, []));
      declareGlobals(main.prolog, scope, []);
      libraries.forEach(([decls, state]) => compileBodies(decls, state));
      const contextDefault = compileBodies(main.prolog, scope);
      const contextTypes = [
        ...contextTypesOf(main.prolog, scope),
        ...libraries.flatMap(([decls, state]) => contextTypesOf(decls, state)),
      ];
      return { body: compileExpr(main.body, scope), layout, program, contextDefault, contextTypes };
    },
  });
};

/**
 * Compile parts of a query's body on their own, in its static context: the
 * prolog's globals and functions, then each expression of `parts` (each in
 * the body's scope), as a streamed query compiles its predicates and the
 * operations on each match.
 */
export const compileParts = (
  query: Query,
  externals: ReadonlyArray<string>,
  parts: ReadonlyArray<ExprT>,
): ReadonlyArray<Code> => {
  const program = new Program();
  const scope: Scope = {
    statics: scopeOf(query.context),
    vars: HashMap.empty(),
    layout: new Layout(undefined),
    program,
  };
  declareGlobals([], scope, externals);
  if (query.language === "XQuery" && Module.$is("Main")(query.module)) {
    declareGlobals(query.module.prolog, scope, []);
    compileBodies(query.module.prolog, scope);
  }
  return parts.map((part) => compileExpr(part, scope));
};

/** Run a compiled query; a query that declares a default context item uses it when the host gives none. */
export const runCompiled = (compiled: Compiled, dyn: Dynamic): Sequence => {
  const { contextDefault, contextTypes } = compiled;
  // The context item, the host's or the declared default, must be exactly
  // one item of every declared type (XQuery 3.1 §4.17).
  const given =
    dyn.initialContext === undefined
      ? contextDefault === undefined
        ? undefined
        : matchType(
            anySingleItem,
            contextDefault(new Ctx(undefined, 0, 0, [], dyn)),
            "the context item",
          )
      : [dyn.initialContext];
  const initial =
    given === undefined
      ? undefined
      : contextTypes.reduce(
          (accumulated, contextType) => matchType(contextType, accumulated, "the context item"),
          given,
        )[0];
  const run = initial === dyn.initialContext ? dyn : { ...dyn, initialContext: initial };
  return compiled.body(new Ctx(initial, 1, 1, [], run));
};
