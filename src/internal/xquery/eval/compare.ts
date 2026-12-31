/**
 * Comparing atomic values (value comparisons `eq` … `ge`, general
 * comparisons `=` … `>=` with XPath 3.1's rules for `xs:untypedAtomic`), and
 * `fn:deep-equal`.
 *
 * Strings compare by Unicode code point (the default collation). Dates and
 * times compare as points on the timeline, a value without a timezone taking
 * the implicit one. `deep-equal` walks with an explicit stack, so neither
 * deep trees nor deeply nested arrays use the call stack.
 */
import * as Array from "effect/Array";
import * as BigDecimal from "effect/BigDecimal";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { QName } from "../../../Name.ts";
import { AtomicValue, atomicString } from "../atomic.ts";
import {
  ArrayItem,
  atomize,
  effectiveBooleanValue,
  isAtomic,
  isNode,
  MapItem,
  type Item,
  type Sequence,
} from "../item.ts";
import type { XdmNode } from "../node.ts";
import { AtomicTypes, derivesFrom, isNumericType, type AtomicType } from "../types.ts";
import { castAtomic, isStringLike, toDecimal, toNumber } from "./cast.ts";
import { orElse, raise, unwrap } from "./raise.ts";
import { durationOf, isTemporal, partsOf, timelineSeconds } from "./temporal.ts";
import { uriOf } from "../../qnames.ts";

const isQName = Schema.is(QName);

/** A value comparison operator. */
export type ValueOp = "eq" | "ne" | "lt" | "le" | "gt" | "ge";

const generalOps: ReadonlyArray<readonly [string, ValueOp]> = [
  ["=", "eq"],
  ["!=", "ne"],
  ["<", "lt"],
  ["<=", "le"],
  [">", "gt"],
  [">=", "ge"],
];

/** The value comparison a general comparison operator makes, if `op` is one. */
export const generalToValue = (op: string): ValueOp | undefined =>
  generalOps.find(([general]) => general === op)?.[1];

/** Compare strings by code point: negative, zero or positive. */
export const compareCodepoints = (left: string, right: string): number => {
  if (left === right) return 0;
  const smallest = Math.min(left.length, right.length);
  for (let index = 0; index < smallest; index++) {
    const code = left.charCodeAt(index);
    const yValue = right.charCodeAt(index);
    // UTF-16 order is code point order except that surrogates (U+D800–U+DFFF,
    // the halves of characters above U+FFFF) must sort after U+E000–U+FFFF.
    if (code !== yValue) return codepointRank(code) - codepointRank(yValue);
  }
  return left.length - right.length;
};

const codepointRank = (unit: number): number =>
  unit >= 0xd800 && unit <= 0xdfff ? unit + 0x2000 : unit >= 0xe000 ? unit - 0x800 : unit;

const floating = (atomicType: AtomicType): boolean =>
  atomicType.primitive === "double" || atomicType.primitive === "float";

const order = <A>(left: A, right: A): number => (left < right ? -1 : left > right ? 1 : 0);

const compareFloating = (left: number, right: number): number =>
  Number.isNaN(left) || Number.isNaN(right) ? Number.NaN : order(left, right);

const compareNumeric = (left: AtomicValue, right: AtomicValue): number => {
  if (floating(left.type) || floating(right.type)) {
    // Promotion to xs:float (neither is a double) rounds both to single precision.
    const single = left.type.primitive !== "double" && right.type.primitive !== "double";
    const rounded = single ? Math.fround(toNumber(left)) : toNumber(left);
    const yValue = single ? Math.fround(toNumber(right)) : toNumber(right);
    return compareFloating(rounded, yValue);
  }
  if (Predicate.isBigInt(left.value) && Predicate.isBigInt(right.value))
    return order(left.value, right.value);
  return BigDecimal.Order(toDecimal(left), toDecimal(right));
};

const stringish = (atomicType: AtomicType) =>
  isStringLike(atomicType) || derivesFrom(atomicType, AtomicTypes.anyURI);

const bytesCompare = (left: Uint8Array, right: Uint8Array): number => {
  const firstIndex = Array.findFirstIndex(
    Array.fromIterable(left),
    (byte, index) => byte !== right[index],
  );
  return Option.match(firstIndex, {
    onNone: () => left.length - right.length,
    onSome: (position) =>
      position >= right.length ? 1 : (left[position] ?? 0) - (right[position] ?? 0),
  });
};

const compareDurations = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  ordering: boolean,
  offset?: number,
) => {
  const firstDurationParts = durationOf(firstAtomicValue);
  const secondDurationParts = durationOf(secondAtomicValue);
  if (!ordering)
    return firstDurationParts.months === secondDurationParts.months &&
      BigDecimal.equals(firstDurationParts.seconds, secondDurationParts.seconds)
      ? 0
      : 1;
  if (
    firstAtomicValue.type === AtomicTypes.yearMonthDuration &&
    secondAtomicValue.type === AtomicTypes.yearMonthDuration
  )
    return firstDurationParts.months < secondDurationParts.months
      ? -1
      : firstDurationParts.months > secondDurationParts.months
        ? 1
        : 0;
  if (
    firstAtomicValue.type === AtomicTypes.dayTimeDuration &&
    secondAtomicValue.type === AtomicTypes.dayTimeDuration
  )
    return BigDecimal.Order(firstDurationParts.seconds, secondDurationParts.seconds);
  return raise(
    "XPTY0004",
    `xs:${firstAtomicValue.type.name} and xs:${secondAtomicValue.type.name} values have no order`,
    offset,
  );
};

const compareTemporal = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  implicit: number,
): number => {
  const [firstOption, secondOption] = [partsOf(firstAtomicValue), partsOf(secondAtomicValue)];
  if (Option.isNone(firstOption) || Option.isNone(secondOption))
    return atomicString(firstAtomicValue) === atomicString(secondAtomicValue) ? 0 : Number.NaN;
  const time = (dateTimeParts: typeof firstOption.value) =>
    firstAtomicValue.type.primitive === "time" && dateTimeParts.hour === 24
      ? { ...dateTimeParts, hour: 0 }
      : dateTimeParts;
  return BigDecimal.Order(
    timelineSeconds(time(firstOption.value), implicit),
    timelineSeconds(time(secondOption.value), implicit),
  );
};

const noOrder = (atomicValue: AtomicValue, offset?: number): never =>
  raise("XPTY0004", `xs:${atomicValue.type.name} values have no order`, offset);

const isQNameValue = (value: unknown): value is QName => isQName(value);

const incomparable = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  offset?: number,
): never =>
  raise(
    "XPTY0004",
    `xs:${firstAtomicValue.type.name} and xs:${secondAtomicValue.type.name} values cannot be compared`,
    offset,
  );

/** Compare values of the same kind that aren't numbers, strings, durations or dates. */
const compareOther = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  ordering: boolean,
  offset?: number,
): number => {
  const firstValue = firstAtomicValue.value;
  const secondValue = secondAtomicValue.value;
  if (Predicate.isBoolean(firstValue) && Predicate.isBoolean(secondValue))
    return Number(firstValue) - Number(secondValue);
  if (
    isQNameValue(firstValue) &&
    isQNameValue(secondValue) &&
    firstAtomicValue.type.primitive === secondAtomicValue.type.primitive
  )
    return ordering
      ? noOrder(firstAtomicValue, offset)
      : uriOf(firstValue) === uriOf(secondValue) && firstValue.local === secondValue.local
        ? 0
        : 1;
  if (
    firstValue instanceof Uint8Array &&
    secondValue instanceof Uint8Array &&
    firstAtomicValue.type.primitive === secondAtomicValue.type.primitive
  )
    return bytesCompare(firstValue, secondValue);
  return incomparable(firstAtomicValue, secondAtomicValue, offset);
};

/**
 * Compare two atomic values (untypedAtomic already cast): negative, zero or
 * positive, NaN when unordered (a NaN operand). `ordering` asks for an order,
 * not just equality: types that only have equality fail with `err:XPTY0004`.
 */
const compareAtomic = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  ordering: boolean,
  implicitTimezone: number,
  offset?: number,
  strings: StringOrder = compareCodepoints,
): number => {
  if (isNumericType(firstAtomicValue.type) && isNumericType(secondAtomicValue.type))
    return compareNumeric(firstAtomicValue, secondAtomicValue);
  if (stringish(firstAtomicValue.type) && stringish(secondAtomicValue.type))
    return strings(String(firstAtomicValue.value), String(secondAtomicValue.value));
  if (
    firstAtomicValue.type.primitive === "duration" &&
    secondAtomicValue.type.primitive === "duration"
  )
    return compareDurations(firstAtomicValue, secondAtomicValue, ordering, offset);
  if (
    isTemporal(firstAtomicValue.type) &&
    firstAtomicValue.type.primitive === secondAtomicValue.type.primitive
  ) {
    if (
      ordering &&
      ["gYearMonth", "gYear", "gMonthDay", "gDay", "gMonth"].includes(
        firstAtomicValue.type.primitive,
      )
    )
      return noOrder(firstAtomicValue, offset);
    return compareTemporal(firstAtomicValue, secondAtomicValue, implicitTimezone);
  }
  return compareOther(firstAtomicValue, secondAtomicValue, ordering, offset);
};

/** How strings compare under a collation: negative, zero or positive. */
export type StringOrder = (a: string, b: string) => number;

/**
 * Compare two atomic values for ordering, as `fn:min`, `fn:max` and
 * `fn:sort` do: negative, zero or positive, NaN when either is NaN; strings
 * by `strings`; `err:XPTY0004` for values without an order between them.
 */
export const orderAtomic = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  implicitTimezone: number,
  strings: StringOrder = compareCodepoints,
  offset?: number,
): number =>
  compareAtomic(
    asString(firstAtomicValue),
    asString(secondAtomicValue),
    true,
    implicitTimezone,
    offset,
    strings,
  );

/** Whether a comparison result satisfies an operator. */
const holds = (op: ValueOp, code: number): boolean => {
  if (Number.isNaN(code)) return op === "ne";
  const outcomes: Readonly<Record<ValueOp, boolean>> = {
    eq: code === 0,
    ne: code !== 0,
    lt: code < 0,
    le: code <= 0,
    gt: code > 0,
    ge: code >= 0,
  };
  return outcomes[op];
};

/** `xs:untypedAtomic` as a value comparison takes it: as `xs:string`. */
const asString = (atomicValue: AtomicValue): AtomicValue =>
  atomicValue.type === AtomicTypes.untypedAtomic
    ? AtomicValue.string(String(atomicValue.value))
    : atomicValue;

/** A value comparison of two atomic values. */
export const valueCompare = (
  op: ValueOp,
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  implicitTimezone: number,
  offset?: number,
  strings: StringOrder = compareCodepoints,
): boolean =>
  holds(
    op,
    compareAtomic(
      asString(firstAtomicValue),
      asString(secondAtomicValue),
      op !== "eq" && op !== "ne",
      implicitTimezone,
      offset,
      strings,
    ),
  );

/**
 * The order of two atomic values (untypedAtomic as string), as `order by`
 * sorts them: negative, zero or positive; `err:XPTY0004` for values with no
 * order between them.
 */
export const orderCompare = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  implicitTimezone: number,
  offset?: number,
  strings: StringOrder = compareCodepoints,
): number => {
  const compareAtomicValue = compareAtomic(
    asString(firstAtomicValue),
    asString(secondAtomicValue),
    true,
    implicitTimezone,
    offset,
    strings,
  );
  return Number.isNaN(compareAtomicValue) ? 0 : compareAtomicValue;
};

/** The operands of one pair of a general comparison, `xs:untypedAtomic` converted as XPath 3.1 §3.7.2 says. */
const generalPair = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  offset?: number,
): readonly [AtomicValue, AtomicValue] => {
  const ua = firstAtomicValue.type === AtomicTypes.untypedAtomic;
  const ub = secondAtomicValue.type === AtomicTypes.untypedAtomic;
  if (ua && ub) return [asString(firstAtomicValue), asString(secondAtomicValue)];
  if (ua)
    return [convertUntyped(firstAtomicValue, secondAtomicValue.type, offset), secondAtomicValue];
  if (ub)
    return [firstAtomicValue, convertUntyped(secondAtomicValue, firstAtomicValue.type, offset)];
  return [firstAtomicValue, secondAtomicValue];
};

const convertUntyped = (
  atomicValue: AtomicValue,
  other: AtomicType,
  offset?: number,
): AtomicValue =>
  isNumericType(other)
    ? castAtomic(atomicValue, AtomicTypes.double, undefined, offset)
    : isStringLike(other) || derivesFrom(other, AtomicTypes.anyURI)
      ? asString(atomicValue)
      : castAtomic(atomicValue, other, undefined, offset);

/** A general comparison: true when some pair of the operands' atomized items compares true. */
export const generalCompare = (
  op: ValueOp,
  left: Sequence,
  right: Sequence,
  implicitTimezone: number,
  offset?: number,
  strings: StringOrder = compareCodepoints,
): boolean => {
  const xs = unwrap(atomize(left), offset);
  const ys = unwrap(atomize(right), offset);
  return xs.some((atomicValue) =>
    ys.some((other) => {
      const [firstAtomicValue, secondAtomicValue] = generalPair(atomicValue, other, offset);
      return holds(
        op,
        compareAtomic(
          firstAtomicValue,
          secondAtomicValue,
          op !== "eq" && op !== "ne",
          implicitTimezone,
          offset,
          strings,
        ),
      );
    }),
  );
};

/** `fn:number` of an atomic value: the value as an `xs:double`, NaN when it has none. */
export const numberOf = (atomicValue: AtomicValue): AtomicValue =>
  orElse(() => castAtomic(atomicValue, AtomicTypes.double), AtomicValue.double(Number.NaN));

/** A sequence's one `xs:boolean`, when it is exactly that. */
const singleBoolean = (sequence: Sequence): boolean | undefined => {
  const [only] = sequence;
  return sequence.length === 1 &&
    only !== undefined &&
    isAtomic(only) &&
    derivesFrom(only.type, AtomicTypes.boolean)
    ? only.value === true
    : undefined;
};

/**
 * A general comparison in XPath 1.0 compatibility mode (XPath 3.1 §3.7.2):
 * against a single `xs:boolean`, the other operand is taken as its effective
 * boolean value; the ordering operators compare every item as an
 * `xs:double`; and a pair with a number in it compares as two doubles, so
 * the result is what XPath 1.0 gives, and never a type error between them.
 */
export const generalCompareCompatible = (
  op: ValueOp,
  left: Sequence,
  right: Sequence,
  implicitTimezone: number,
  offset?: number,
  strings: StringOrder = compareCodepoints,
): boolean => {
  const ordering = op !== "eq" && op !== "ne";
  const lb = singleBoolean(left);
  const rb = singleBoolean(right);
  if (lb !== undefined || rb !== undefined) {
    const currentLb = lb ?? unwrap(effectiveBooleanValue(left), offset);
    const currentRb = rb ?? unwrap(effectiveBooleanValue(right), offset);
    return ordering
      ? holds(op, Number(currentLb) - Number(currentRb))
      : holds(op, currentLb === currentRb ? 0 : 1);
  }
  const xs = unwrap(atomize(left), offset);
  const ys = unwrap(atomize(right), offset);
  const as = ordering ? xs.map(numberOf) : xs;
  const bs = ordering ? ys.map(numberOf) : ys;
  return as.some((atomicValue) =>
    bs.some((other) => {
      const [firstAtomicValue, secondAtomicValue] =
        isNumericType(atomicValue.type) || isNumericType(other.type)
          ? [numberOf(atomicValue), numberOf(other)]
          : generalPair(atomicValue, other, offset);
      return holds(
        op,
        compareAtomic(
          firstAtomicValue,
          secondAtomicValue,
          ordering,
          implicitTimezone,
          offset,
          strings,
        ),
      );
    }),
  );
};

// -----------------------------------------------------------------------------
// fn:deep-equal
// -----------------------------------------------------------------------------

const isNaNValue = (atomicValue: AtomicValue): boolean =>
  Predicate.isNumber(atomicValue.value) && Number.isNaN(atomicValue.value);

/** Whether two atomic values are equal as `deep-equal` takes them: NaN equals NaN, incomparable values are unequal. */
export const atomicDeepEqual = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  implicitTimezone: number,
  strings: StringOrder = compareCodepoints,
): boolean => {
  if (isNaNValue(firstAtomicValue) && isNaNValue(secondAtomicValue)) return true;
  const firstString = asString(firstAtomicValue);
  const secondString = asString(secondAtomicValue);
  const comparable =
    (isNumericType(firstString.type) && isNumericType(secondString.type)) ||
    (stringish(firstString.type) && stringish(secondString.type)) ||
    firstString.type.primitive === secondString.type.primitive;
  if (!comparable) return false;
  const compareAtomicValue = compareAtomic(
    firstString,
    secondString,
    false,
    implicitTimezone,
    undefined,
    strings,
  );
  return compareAtomicValue === 0;
};

/**
 * A key that values equal as {@link atomicDeepEqual} takes them share, for
 * grouping a sequence into candidates to compare one by one (`fn:distinct-values`,
 * `group by`): numbers by their value as a float, strings by the collation's
 * `bucket` (a form equal strings share), and other values by primitive type.
 */
export const equalityBucket = (atomicValue: AtomicValue, bucket: (s: string) => string): string => {
  // Equal numbers of any types round to the same float.
  if (isNumericType(atomicValue.type)) return `n:${String(Math.fround(toNumber(atomicValue)))}`;
  if (isStringLike(atomicValue.type) || atomicValue.type.primitive === "anyURI")
    return `s:${bucket(String(atomicValue.value))}`;
  return `t:${atomicValue.type.primitive}`;
};

const nameKey = (xdmNode: XdmNode): string =>
  Option.match(xdmNode.name, {
    onNone: () => "",
    onSome: (qName) => `{${uriOf(qName) ?? ""}}${qName.local}`,
  });

/** The children deep-equal compares: elements and text (comments and processing instructions don't count). */
const significant = (xdmNode: XdmNode): Sequence =>
  xdmNode.children.filter((child) => child.kind === "element" || child.kind === "text");

/** Whether two nodes match on their own (kind, name, value, attributes); their children are compared separately. */
const nodeShallowEqual = (
  firstXdmNode: XdmNode,
  secondXdmNode: XdmNode,
  strings: StringOrder,
): boolean => {
  if (firstXdmNode.kind !== secondXdmNode.kind || nameKey(firstXdmNode) !== nameKey(secondXdmNode))
    return false;
  if (firstXdmNode.kind === "document") return true;
  if (firstXdmNode.kind !== "element")
    return strings(firstXdmNode.stringValue, secondXdmNode.stringValue) === 0;
  const attrs = (xdmNode: XdmNode) =>
    HashMap.fromIterable(xdmNode.attributes.map((at) => [nameKey(at), at.stringValue] as const));
  const firstHashMap = attrs(firstXdmNode);
  const secondHashMap = attrs(secondXdmNode);
  return (
    HashMap.size(firstHashMap) === HashMap.size(secondHashMap) &&
    Array.every(Array.fromIterable(firstHashMap), ([key, value]) =>
      Option.exists(HashMap.get(secondHashMap, key), (word) => strings(value, word) === 0),
    )
  );
};

type Pending = Array<readonly [Sequence, Sequence]>;

const nodeStep = (
  firstItem: Item,
  secondItem: Item,
  pending: Pending,
  strings: StringOrder,
): boolean => {
  if (!(
    isNode(firstItem) &&
    isNode(secondItem) &&
    nodeShallowEqual(firstItem, secondItem, strings)
  ))
    return false;
  if (firstItem.kind === "element" || firstItem.kind === "document")
    pending.push([significant(firstItem), significant(secondItem)]);
  return true;
};

const mapStep = (firstMapItem: MapItem, secondMapItem: MapItem, pending: Pending): boolean =>
  firstMapItem.size === secondMapItem.size &&
  firstMapItem.toEntries().every(([key, value]) =>
    Option.match(secondMapItem.get(key), {
      onNone: () => false,
      onSome: (sequence) => {
        pending.push([value, sequence]);
        return true;
      },
    }),
  );

const arrayStep = (
  firstArrayItem: ArrayItem,
  secondArrayItem: ArrayItem,
  pending: Pending,
): boolean => {
  if (firstArrayItem.size !== secondArrayItem.size) return false;
  firstArrayItem.members.forEach((member, index) =>
    pending.push([member, secondArrayItem.members[index] ?? []]),
  );
  return true;
};

const isMapOrArray = (item: Item): boolean => item instanceof MapItem || item instanceof ArrayItem;

/** Compare one pair of items, pushing what remains to compare (children, values, members). */
const itemStep = (
  firstItem: Item,
  secondItem: Item,
  pending: Pending,
  implicitTimezone: number,
  strings: StringOrder,
): boolean => {
  if (isAtomic(firstItem) || isAtomic(secondItem))
    return (
      isAtomic(firstItem) &&
      isAtomic(secondItem) &&
      atomicDeepEqual(firstItem, secondItem, implicitTimezone, strings)
    );
  if (isNode(firstItem) || isNode(secondItem))
    return nodeStep(firstItem, secondItem, pending, strings);
  if (firstItem instanceof MapItem && secondItem instanceof MapItem)
    return mapStep(firstItem, secondItem, pending);
  if (firstItem instanceof ArrayItem && secondItem instanceof ArrayItem)
    return arrayStep(firstItem, secondItem, pending);
  if (isMapOrArray(firstItem) || isMapOrArray(secondItem)) return false;
  return raise("FOTY0015", "deep-equal cannot compare function items");
};

/** `fn:deep-equal`, strings compared by `strings` (the codepoint collation by default). */
export const deepEqual = (
  left: Sequence,
  right: Sequence,
  implicitTimezone: number,
  strings: StringOrder = compareCodepoints,
): boolean => {
  const pending: Pending = [[left, right]];
  const step = (): boolean => {
    const next = pending.pop();
    if (next === undefined) return true;
    const [xs, ys] = next;
    return (
      xs.length === ys.length &&
      xs.every((item, index) =>
        itemStep(item, ys[index] ?? item, pending, implicitTimezone, strings),
      )
    );
  };
  // Each step either fails or consumes one pending pair; the pairs are finite.
  const run = (): boolean => {
    let ok = true;
    while (ok && Array.isArrayNonEmpty(pending)) ok = step();
    return ok;
  };
  return run();
};
