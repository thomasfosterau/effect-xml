/**
 * Sequence types at run time (XPath 3.1 §2.5): resolving the AST's types,
 * matching values against them (`instance of`, `treat as`, `typeswitch`),
 * subtyping between them (function signatures), and the function conversion
 * rules (§3.1.5.2) that coerce arguments and results.
 *
 * Every tree here is untyped: elements are annotated `xs:untyped`,
 * attributes `xs:untypedAtomic`, so a kind test with another type name
 * matches nothing.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { atomicType, AtomicTypes, derivesFrom, isNumericType, type AtomicType } from "../types.ts";
import { AtomicValue } from "../atomic.ts";
import {
  ArrayItem,
  atomize,
  FunctionItem,
  isAtomic,
  isNode,
  MapItem,
  type Item,
  type Sequence,
} from "../item.ts";
import type { XdmNode } from "../node.ts";
import type {
  EQName,
  ItemType as ItemTypeT,
  SequenceType as SequenceTypeT,
} from "../parser/ast.ts";
import { ItemType, SequenceType } from "../parser/ast.ts";
import type { ExpandedName, NameKind } from "../parser/analyze.ts";
import { Namespaces } from "../parser/builtins.ts";
import { castAtomic } from "./cast.ts";
import { type Held, isLazy, samples, toArray } from "./held.ts";
import { raise, unwrap } from "./raise.ts";
import {
  anySequence,
  arityOf,
  callFunction,
  Closure,
  isCallable,
  type ItemTest,
  type SeqType,
  type Signature,
} from "./runtime.ts";

/** Resolves a name as written to its expanded name. */
export type Resolve = (name: EQName, kind: NameKind) => ExpandedName;

const clarkOf = (expandedName: ExpandedName): string =>
  `{${expandedName.uri}}${expandedName.local}`;

const nodeTest = (
  nodeKind: XdmNode["kind"] | undefined,
  name: string | undefined,
  matches: (node: XdmNode) => boolean,
  annotation?: string,
  content?: ItemTest,
): ItemTest => ({ kind: "node", nodeKind, name, annotation, content, matches });

/** The annotation a kind test's type name requires: none for the types every element or attribute has. */
const annotationOf = (type: Option.Option<EQName>, resolve: Resolve): string | undefined =>
  Option.getOrUndefined(
    Option.filter(
      Option.map(type, (eqName) => resolve(eqName, "type")),
      (expandedName) =>
        !(
          expandedName.uri === Namespaces.xs &&
          ["anyType", "anySimpleType", "anyAtomicType"].includes(expandedName.local)
        ),
    ).pipe(Option.map(clarkOf)),
  );

const nameOf = (node: XdmNode): string =>
  Option.match(node.name, {
    onNone: () => "",
    onSome: (qName) => `{${Option.getOrElse(qName.namespace, () => "")}}${qName.local}`,
  });

/** Whether a type annotation named in a kind test admits untyped nodes of `kind`. */
const admitsUntyped = (
  type: Option.Option<EQName>,
  kind: "element" | "attribute",
  resolve: Resolve,
) =>
  Option.match(type, {
    onNone: () => true,
    onSome: (eqName) => {
      const expandedName = resolve(eqName, "type");
      const ok =
        kind === "element"
          ? ["anyType", "untyped"]
          : ["anyType", "anySimpleType", "anyAtomicType", "untypedAtomic"];
      return expandedName.uri === Namespaces.xs && ok.includes(expandedName.local);
    },
  });

/** An element or attribute test: the kind, the name unless it is a wildcard, and the type. */
const namedTest = (
  kind: "element" | "attribute",
  name: Option.Option<EQName>,
  type: Option.Option<EQName>,
  resolve: Resolve,
): ItemTest => {
  const clark = Option.map(
    Option.filter(name, (eqName) => eqName.local !== "*"),
    (eqName) => clarkOf(resolve(eqName, kind)),
  );
  const typed = admitsUntyped(type, kind, resolve);
  const wanted = Option.getOrUndefined(clark);
  return nodeTest(
    kind,
    wanted,
    (node) => typed && node.kind === kind && (wanted === undefined || nameOf(node) === wanted),
    annotationOf(type, resolve),
  );
};

const documentTest = (element: Option.Option<ItemTypeT>, resolve: Resolve): ItemTest => {
  const inner = Option.map(element, (itemType) => itemTest(itemType, resolve));
  const matches = (node: XdmNode): boolean => {
    if (node.kind !== "document") return false;
    return Option.match(inner, {
      onNone: () => true,
      onSome: (target) => {
        const elements = node.children.filter((child) => child.kind === "element");
        const [only] = elements;
        return (
          elements.length === 1 &&
          only !== undefined &&
          !node.children.some((child) => child.kind === "text") &&
          itemMatches(target, only)
        );
      },
    });
  };
  return nodeTest("document", undefined, matches, undefined, Option.getOrUndefined(inner));
};

const atomicTest = (name: EQName, resolve: Resolve): ItemTest => {
  const expandedName = resolve(name, "type");
  if (expandedName.uri === Namespaces.xs && expandedName.local === "numeric")
    return { kind: "numeric" };
  return Option.match(atomicType(expandedName.uri, expandedName.local), {
    onNone: () => raise("XPST0051", `${expandedName.local} is not an atomic type`, name.offset),
    onSome: (type): ItemTest => ({ kind: "atomic", type }),
  });
};

const kindOnly = (kind: XdmNode["kind"]): ItemTest =>
  nodeTest(kind, undefined, (node) => node.kind === kind);

/** Resolve an item type. */
export const itemTest = (itemType: ItemTypeT, resolve: Resolve): ItemTest =>
  ItemType.$match(itemType, {
    AnyItem: (): ItemTest => ({ kind: "item" }),
    Atomic: ({ name }) => atomicTest(name, resolve),
    AnyKind: () => nodeTest(undefined, undefined, () => true),
    Document: ({ element }) => documentTest(element, resolve),
    Element: ({ name, type }) => namedTest("element", name, type, resolve),
    Attribute: ({ name, type }) => namedTest("attribute", name, type, resolve),
    // Without a schema there are no element or attribute declarations to match.
    SchemaElement: () => nodeTest("element", undefined, () => false),
    SchemaAttribute: () => nodeTest("attribute", undefined, () => false),
    ProcessingInstruction: ({ target }) => {
      const wanted = Option.getOrUndefined(target);
      return nodeTest(
        "processing-instruction",
        wanted === undefined ? undefined : `{}${wanted}`,
        (node) =>
          node.kind === "processing-instruction" &&
          (wanted === undefined || Option.exists(node.name, (qName) => qName.local === wanted)),
      );
    },
    Comment: () => kindOnly("comment"),
    Text: () => kindOnly("text"),
    NamespaceNode: () => kindOnly("namespace"),
    AnyFunction: (): ItemTest => ({ kind: "function", params: undefined, result: anySequence }),
    TypedFunction: ({ parameters, result }): ItemTest => ({
      kind: "function",
      params: parameters.map((parameter) => sequenceType(parameter, resolve)),
      result: sequenceType(result, resolve),
    }),
    AnyMap: (): ItemTest => ({ kind: "map", key: undefined, value: anySequence }),
    TypedMap: ({ key, value }): ItemTest => {
      const atomicTestResult = atomicTest(key, resolve);
      return {
        kind: "map",
        key: atomicTestResult.kind === "atomic" ? atomicTestResult.type : AtomicTypes.anyAtomicType,
        value: sequenceType(value, resolve),
      };
    },
    AnyArray: (): ItemTest => ({ kind: "array", member: undefined }),
    TypedArray: ({ member }): ItemTest => ({
      kind: "array",
      member: sequenceType(member, resolve),
    }),
  });

/** The bounds of an occurrence indicator. */
const occurrence = (output: string): readonly [number, number] =>
  output === "?"
    ? [0, 1]
    : output === "*"
      ? [0, Infinity]
      : output === "+"
        ? [1, Infinity]
        : [1, 1];

/** Resolve a sequence type. */
export const sequenceType = (target: SequenceTypeT, resolve: Resolve, text = ""): SeqType => {
  if (SequenceType.$is("EmptySequence")(target))
    return { item: undefined, min: 0, max: 0, text: text || "empty-sequence()" };
  const [min, max] = occurrence(target.occurrence);
  return { item: itemTest(target.item, resolve), min, max, text: text || "the declared type" };
};

/** A sequence type of one atomic type and an occurrence (for built-in signatures and constructor functions). */
const atomicSeqType = (type: AtomicType, min: number, max: number): SeqType => ({
  item: { kind: "atomic", type },
  min,
  max,
  text: `xs:${type.name}${min === 0 ? (max === 1 ? "?" : "*") : max === 1 ? "" : "+"}`,
});

// -----------------------------------------------------------------------------
// Matching
// -----------------------------------------------------------------------------

const xsAnyAtomic: SeqType = atomicSeqType(AtomicTypes.anyAtomicType, 1, 1);
const xsInteger: SeqType = atomicSeqType(AtomicTypes.integer, 1, 1);

/** The signature a function item has: its own, or what maps, arrays and host functions are typed as. */
export const signatureOf = (item: FunctionItem | MapItem | ArrayItem): Signature => {
  if (item instanceof Closure) return item.signature;
  if (item instanceof MapItem) return { params: [xsAnyAtomic], result: anySequence };
  if (item instanceof ArrayItem) return { params: [xsInteger], result: anySequence };
  return {
    params: globalThis.Array.from({ length: item.arity }, () => anySequence),
    result: anySequence,
  };
};

const functionMatches = (
  test: Extract<ItemTest, { kind: "function" }>,
  item: FunctionItem | MapItem | ArrayItem,
): boolean => {
  if (test.params === undefined) return true;
  if (arityOf(item) !== test.params.length) return false;
  // A map is a function whose result is a value or, for a key it lacks, the empty sequence.
  if (item instanceof MapItem)
    return (
      sequenceMatches(test.result, []) &&
      item.toEntries().every(([, value]) => sequenceMatches(test.result, value))
    );
  if (item instanceof ArrayItem)
    return item.members.every((member) => sequenceMatches(test.result, member));
  const sig = signatureOf(item);
  return (
    test.params.every((param, index) => seqSubtype(param, sig.params[index] ?? anySequence)) &&
    seqSubtype(sig.result, test.result)
  );
};

/** Whether an item matches an item type. */
const itemMatches = (test: ItemTest, item: Item): boolean => {
  if (test.kind === "item") return true;
  if (test.kind === "atomic") return isAtomic(item) && derivesFrom(item.type, test.type);
  if (test.kind === "numeric") return isAtomic(item) && isNumericType(item.type);
  if (test.kind === "node") return isNode(item) && test.matches(item);
  if (test.kind === "function") return isCallable(item) && functionMatches(test, item);
  if (test.kind === "map")
    return (
      item instanceof MapItem &&
      (test.key === undefined ||
        item
          .toEntries()
          .every(
            ([key, value]) =>
              derivesFrom(key.type, test.key ?? key.type) && sequenceMatches(test.value, value),
          ))
    );
  return (
    item instanceof ArrayItem &&
    (test.member === undefined ||
      item.members.every((member) => sequenceMatches(test.member ?? anySequence, member)))
  );
};

/** Whether a sequence matches a sequence type. */
export const sequenceMatches = (seqType: SeqType, sequence: Sequence): boolean => {
  if (sequence.length < seqType.min || sequence.length > seqType.max) return false;
  const item = seqType.item;
  return item === undefined
    ? Array.isReadonlyArrayEmpty(sequence)
    : sequence.every((value) => itemMatches(item, value));
};

// -----------------------------------------------------------------------------
// Subtyping
// -----------------------------------------------------------------------------

const atomicSubtype = (left: ItemTest, right: ItemTest): boolean => {
  if (right.kind === "numeric")
    return left.kind === "numeric" || (left.kind === "atomic" && isNumericType(left.type));
  if (right.kind !== "atomic") return false;
  if (left.kind === "numeric") return right.type === AtomicTypes.anyAtomicType;
  return left.kind === "atomic" && derivesFrom(left.type, right.type);
};

/** Whether a node test is at least as narrow as another: same kind, name, annotation and document content. */
const nodeSubtype = (first: ItemTest, node: Extract<ItemTest, { kind: "node" }>): boolean => {
  if (first.kind !== "node") return false;
  if (node.nodeKind === undefined) return true;
  if (first.nodeKind !== node.nodeKind || (node.name !== undefined && first.name !== node.name))
    return false;
  if (node.annotation !== undefined && first.annotation !== node.annotation) return false;
  const content = node.content;
  return (
    content === undefined || (first.content !== undefined && itemSubtype(first.content, content))
  );
};

/** Subtyping against a function test: maps and arrays are functions of one argument. */
const functionSubtype = (
  first: ItemTest,
  second: Extract<ItemTest, { kind: "function" }>,
): boolean => {
  const params = second.params;
  if (params === undefined)
    return first.kind === "function" || first.kind === "map" || first.kind === "array";
  if (first.kind === "map") return params.length === 1 && seqSubtype(first.value, second.result);
  if (first.kind === "array")
    return params.length === 1 && seqSubtype(first.member ?? anySequence, second.result);
  if (
    first.kind !== "function" ||
    first.params === undefined ||
    first.params.length !== params.length
  )
    return false;
  const own = first.params;
  return (
    params.every((param, index) => seqSubtype(param, own[index] ?? anySequence)) &&
    seqSubtype(first.result, second.result)
  );
};

const mapSubtype = (first: ItemTest, second: Extract<ItemTest, { kind: "map" }>): boolean => {
  if (first.kind !== "map") return false;
  if (second.key === undefined) return true;
  return (
    first.key !== undefined &&
    derivesFrom(first.key, second.key) &&
    seqSubtype(first.value, second.value)
  );
};

const arraySubtype = (first: ItemTest, second: Extract<ItemTest, { kind: "array" }>): boolean => {
  if (first.kind !== "array") return false;
  if (second.member === undefined) return true;
  return first.member !== undefined && seqSubtype(first.member, second.member);
};

/** Whether every item of type `left` is of type `right` (XPath 3.1 §2.5.6.2). */
const itemSubtype = (left: ItemTest, right: ItemTest): boolean => {
  if (right.kind === "item") return true;
  if (right.kind === "atomic" || right.kind === "numeric") return atomicSubtype(left, right);
  if (right.kind === "node") return nodeSubtype(left, right);
  if (right.kind === "function") return functionSubtype(left, right);
  if (right.kind === "map") return mapSubtype(left, right);
  return arraySubtype(left, right);
};

/** Whether every sequence of type `a` is of type `b`. */
const seqSubtype = (left: SeqType, right: SeqType): boolean => {
  if (left.item === undefined) return right.min === 0;
  if (right.item === undefined) return false;
  return left.min >= right.min && left.max <= right.max && itemSubtype(left.item, right.item);
};

// -----------------------------------------------------------------------------
// The function conversion rules
// -----------------------------------------------------------------------------

/** An `xs:untypedAtomic` for an expected atomic type: cast, unless the type depends on in-scope namespaces (`err:XPTY0117`). */
const convertUntyped = (
  atomicValue: AtomicValue,
  target: AtomicType,
  offset?: number,
): AtomicValue => {
  if (target === AtomicTypes.anyAtomicType || target === AtomicTypes.untypedAtomic)
    return atomicValue;
  // The prefixes of an untyped value have no namespace context to resolve them in (XQuery 3.1 §3.1.5.2).
  if (derivesFrom(target, AtomicTypes.QName) || derivesFrom(target, AtomicTypes.NOTATION))
    return raise(
      "XPTY0117",
      `an xs:untypedAtomic cannot be converted to xs:${target.name}, which depends on in-scope namespaces`,
      offset,
    );
  return castAtomic(atomicValue, target, undefined, offset);
};

/** Convert an atomized value to an expected atomic type: cast `xs:untypedAtomic`, promote numbers and URIs. */
const convertAtomic = (atomicValue: AtomicValue, test: ItemTest, offset?: number): AtomicValue => {
  if (test.kind === "numeric") {
    return atomicValue.type === AtomicTypes.untypedAtomic
      ? castAtomic(atomicValue, AtomicTypes.double, undefined, offset)
      : atomicValue;
  }
  if (test.kind !== "atomic") return atomicValue;
  const target = test.type;
  if (atomicValue.type === AtomicTypes.untypedAtomic)
    return convertUntyped(atomicValue, target, offset);
  if (derivesFrom(atomicValue.type, target)) return atomicValue;
  const promotes =
    (target === AtomicTypes.double && isNumericType(atomicValue.type)) ||
    (target === AtomicTypes.float &&
      (atomicValue.type.primitive === "decimal" || atomicValue.type.primitive === "float")) ||
    (target === AtomicTypes.string && derivesFrom(atomicValue.type, AtomicTypes.anyURI));
  return promotes ? castAtomic(atomicValue, target, undefined, offset) : atomicValue;
};

const mismatch = (seqType: SeqType, sequence: Sequence, what: string, offset?: number): never => {
  const got =
    sequence.length === 1 && sequence[0] !== undefined && isAtomic(sequence[0])
      ? `an xs:${sequence[0].type.name}`
      : `${sequence.length} items`;
  return raise("XPTY0004", `${what} must be ${seqType.text}, not ${got}`, offset);
};

/**
 * Whether a map or array can stand for a function type unchanged: every
 * argument the type admits is a valid key (an atomic value for a map, an
 * integer for an array), every value is of the result type, and for a map the
 * result type admits the empty sequence a missing key returns (`map(K, V)` is
 * a `function(xs:anyAtomicType) as V?`, XPath 3.1 §2.5.6.1).
 */
const standsFor = (
  test: Extract<ItemTest, { kind: "function" }>,
  params: ReadonlyArray<SeqType>,
  item: MapItem | ArrayItem,
): boolean => {
  const own = signatureOf(item).params;
  return (
    params.every((param, index) => seqSubtype(param, own[index] ?? anySequence)) &&
    (item instanceof ArrayItem || test.result.min === 0) &&
    functionMatches(test, item)
  );
};

/**
 * A function item, map or array coerced to a function type (XPath 3.1
 * §3.1.5.3): called through a wrapper that converts its arguments to the
 * expected parameter types and its result to the expected result type. A map
 * or array that already stands for the type is passed through, so it stays a
 * map or array; one that does not (`[1, true()]` where a predicate is
 * expected) is wrapped like any other function item.
 */
const coerceFunction = (
  test: Extract<ItemTest, { kind: "function" }>,
  item: Item,
  what: string,
  offset?: number,
): Item => {
  if (test.params === undefined) return item;
  if (!isCallable(item) || arityOf(item) !== test.params.length)
    return raise("XPTY0004", `${what} must be a function of arity ${test.params.length}`, offset);
  const params = test.params;
  const isFunction = item instanceof FunctionItem;
  if (!isFunction && standsFor(test, params, item)) return item;
  const sig: Signature = { params, result: test.result };
  return new Closure(isFunction ? item.name : Option.none(), sig, (args) =>
    coerce(
      test.result,
      callFunction(
        item,
        args.map((arg, index) =>
          coerce(params[index] ?? anySequence, arg, `argument ${index + 1}`, offset),
        ),
        offset,
      ),
      "the result",
      offset,
    ),
  );
};

/** Whether a sequence, held lazily or not, matches a sequence type; a range's items are never built. */
export const heldMatches = (seqType: SeqType, held: Held): boolean =>
  isLazy(held)
    ? held.size >= BigInt(seqType.min) &&
      held.size <= seqType.max &&
      sequenceMatches({ ...seqType, min: 0, max: Infinity }, samples(held))
    : sequenceMatches(seqType, held);

/** {@link matchType} of a sequence that may be held lazily. */
export const matchHeld = (seqType: SeqType, held: Held, what: string, offset?: number): Held =>
  heldMatches(seqType, held) ? held : mismatch(seqType, toArray(held, offset), what, offset);

/**
 * `s` if it matches `t`, else `err:XPTY0004`: SequenceType matching with no
 * conversion, as a declared variable's or context item's value is checked
 * in XQuery 3.1 (§4.16, §4.17).
 */
export const matchType = (
  seqType: SeqType,
  sequence: Sequence,
  what: string,
  offset?: number,
): Sequence =>
  sequenceMatches(seqType, sequence) ? sequence : mismatch(seqType, sequence, what, offset);

/** The sequence type of exactly one item of `t`, as `declare context item as t` declares. */
export const singleItemType = (itemType: ItemTypeT, resolve: Resolve): SeqType => ({
  item: itemTest(itemType, resolve),
  min: 1,
  max: 1,
  text: "the declared context item type",
});

/** Exactly one item of any kind: the context item's type when none is declared. */
export const anySingleItem: SeqType = {
  item: { kind: "item" },
  min: 1,
  max: 1,
  text: "exactly one item",
};

/**
 * Apply the function conversion rules to a value for a parameter or result
 * of type `t`: atomize and convert for atomic types, coerce function items
 * to function types, then check the type, failing with `err:XPTY0004`.
 */
export const coerce = (
  seqType: SeqType,
  sequence: Sequence,
  what: string,
  offset?: number,
): Sequence => {
  const test = seqType.item;
  if (test === undefined)
    return Array.isReadonlyArrayEmpty(sequence)
      ? sequence
      : mismatch(seqType, sequence, what, offset);
  let value = sequence;
  if (test.kind === "atomic" || test.kind === "numeric")
    value = unwrap(atomize(sequence), offset).map((atomicValue) =>
      convertAtomic(atomicValue, test, offset),
    );
  else if (test.kind === "function" && test.params !== undefined)
    value = sequence.map((item) => coerceFunction(test, item, what, offset));
  return sequenceMatches(seqType, value) ? value : mismatch(seqType, value, what, offset);
};

/**
 * {@link coerce} of a sequence that may be held lazily. Items that match the
 * type already are not converted, so a matching range stays held.
 */
export const coerceHeld = (seqType: SeqType, held: Held, what: string, offset?: number): Held =>
  isLazy(held) && heldMatches(seqType, held)
    ? held
    : coerce(seqType, toArray(held, offset), what, offset);
