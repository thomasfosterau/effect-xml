/**
 * The numeric functions of F&O 3.1 §4 (`abs`, `ceiling`, `floor`, `round`,
 * `round-half-to-even`, `fn:random-number-generator`), the aggregate
 * functions of §14.4 (`count` is a core one; `sum`, `avg`, `min`, `max`) and
 * the trigonometric and exponential functions of §4.8 (`math:*`).
 *
 * A numeric function's result has the input's primitive numeric type (an
 * `xs:int` gives an `xs:integer`). Rounding a float or double to a precision
 * rounds its shortest decimal form, so `round(1.005e0, 2)` is `1.01e0`.
 */
import * as Array from "effect/Array";
import * as BigDecimal from "effect/BigDecimal";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import { AtomicValue, atomicString } from "../../atomic.ts";
import { MapItem, type Item, type Sequence } from "../../item.ts";
import { AtomicTypes, derivesFrom, isNumericType, type AtomicType } from "../../types.ts";
import { arithmetic } from "../arith.ts";
import { castAtomic, isStringLike, toNumber } from "../cast.ts";
import { orderAtomic } from "../compare.ts";
import { raise } from "../raise.ts";
import { anySequence, Closure, type SeqType } from "../runtime.ts";
import { collationArg } from "./collation.ts";
import type { BuiltinSpec, Call } from "./define.ts";
import { arg, atomOf, atomsOf, optionalAtom } from "./values.ts";

// -----------------------------------------------------------------------------
// Rounding
// -----------------------------------------------------------------------------

type Mode = "ceil" | "floor" | "half-ceil" | "half-even";

const decimalOf = (count: number): BigDecimal.BigDecimal =>
  Option.getOrElse(BigDecimal.fromString(String(count)), () => BigDecimal.fromBigInt(0n));

const bigintOf = (bigDecimal: BigDecimal.BigDecimal): bigint =>
  bigDecimal.scale >= 0
    ? bigDecimal.value / 10n ** BigInt(bigDecimal.scale)
    : bigDecimal.value * 10n ** BigInt(-bigDecimal.scale);

/** A floating-point value rounded to `precision` fractional digits; zeros keep their sign. */
const roundFloating = (count: number, mode: Mode, precision: number): number => {
  if (!Number.isFinite(count) || count === 0) return count;
  const radius = BigDecimal.toNumberUnsafe(
    BigDecimal.round(decimalOf(count), { scale: precision, mode }),
  );
  return radius === 0 && count < 0 ? -0 : radius;
};

/** A number rounded with a mode to a precision, keeping its primitive numeric type. */
const roundNumber = (atomicValue: AtomicValue, mode: Mode, precision: number): AtomicValue => {
  const value = atomicValue.value;
  if (Predicate.isBigInt(value))
    return AtomicValue.integer(
      precision >= 0
        ? value
        : bigintOf(BigDecimal.round(BigDecimal.fromBigInt(value), { scale: precision, mode })),
    );
  if (BigDecimal.isBigDecimal(value))
    return AtomicValue.decimal(
      BigDecimal.normalize(BigDecimal.round(value, { scale: precision, mode })),
    );
  const count = toNumber(atomicValue);
  const ceiling =
    mode === "ceil"
      ? Math.ceil(count)
      : mode === "floor"
        ? Math.floor(count)
        : roundFloating(count, mode, precision);
  return atomicValue.type.primitive === "float"
    ? AtomicValue.float(ceiling)
    : AtomicValue.double(ceiling);
};

const absolute = (atomicValue: AtomicValue): AtomicValue => {
  const value = atomicValue.value;
  if (Predicate.isBigInt(value)) return AtomicValue.integer(value < 0n ? -value : value);
  if (BigDecimal.isBigDecimal(value)) return AtomicValue.decimal(BigDecimal.abs(value));
  const magnitude = Math.abs(toNumber(atomicValue));
  return atomicValue.type.primitive === "float"
    ? AtomicValue.float(magnitude)
    : AtomicValue.double(magnitude);
};

/** A function of one optional number. */
const ofNumber = (name: string, transform: (a: AtomicValue) => AtomicValue): BuiltinSpec => ({
  name,
  params: ["xs:numeric?"],
  result: "xs:numeric?",
  impl: (args) => {
    const atomicValue = optionalAtom(arg(args, 0));
    return atomicValue === undefined ? [] : [transform(atomicValue)];
  },
});

/** `round` or `round-half-to-even`, at both arities. */
const rounding = (name: string, mode: Mode): ReadonlyArray<BuiltinSpec> => [
  ofNumber(name, (atomicValue) => roundNumber(atomicValue, mode, 0)),
  {
    name,
    params: ["xs:numeric?", "xs:integer"],
    result: "xs:numeric?",
    impl: (args) => {
      const atomicValue = optionalAtom(arg(args, 0));
      const numberValue = Number(atomOf(arg(args, 1)).value);
      return atomicValue === undefined
        ? []
        : [roundNumber(atomicValue, mode, Math.max(-10_000, Math.min(10_000, numberValue)))];
    },
  },
];

// -----------------------------------------------------------------------------
// Aggregates
// -----------------------------------------------------------------------------

/** The values an aggregate works on: `xs:untypedAtomic` cast to `xs:double`. */
const aggregated = (args: ReadonlyArray<Sequence>): ReadonlyArray<AtomicValue> =>
  atomsOf(arg(args, 0)).map((atomicValue) =>
    atomicValue.type === AtomicTypes.untypedAtomic
      ? castAtomic(atomicValue, AtomicTypes.double)
      : atomicValue,
  );

/** Which values `sum` and `avg` can add together: numbers, or durations of one of the two ordered kinds. */
const sumKind = (atomicType: AtomicType): string | undefined =>
  isNumericType(atomicType)
    ? "numeric"
    : derivesFrom(atomicType, AtomicTypes.yearMonthDuration)
      ? "yearMonthDuration"
      : derivesFrom(atomicType, AtomicTypes.dayTimeDuration)
        ? "dayTimeDuration"
        : undefined;

/** `err:FORG0006` unless `sum` and `avg` can add these values: all numbers, or all durations of one ordered kind. */
const summable = (values: ReadonlyArray<AtomicValue>, name: string, offset: number): void => {
  const [first] = values;
  const sumKindText = first === undefined ? "numeric" : sumKind(first.type);
  if (sumKindText === undefined || values.some((value) => sumKind(value.type) !== sumKindText))
    raise(
      "FORG0006",
      `${name} needs numbers or durations of one kind, not ${values.map((value) => `xs:${value.type.name}`).join(", ")}`,
      offset,
    );
};

const total = (values: ReadonlyArray<AtomicValue>, call: Call): Sequence => {
  const first: Sequence = values.slice(0, 1);
  return Array.reduce(values.slice(1), first, (acc, value) =>
    arithmetic("+", acc, [value], call.ctx.dyn.implicitTimezone, call.offset),
  );
};

const sum = (args: ReadonlyArray<Sequence>, call: Call): Sequence => {
  const values = aggregated(args);
  summable(values, "fn:sum", call.offset);
  if (Array.isReadonlyArrayEmpty(values))
    return args.length > 1 ? arg(args, 1) : [AtomicValue.integer(0n)];
  return total(values, call);
};

const average = (args: ReadonlyArray<Sequence>, call: Call): Sequence => {
  const values = aggregated(args);
  summable(values, "fn:avg", call.offset);
  if (Array.isReadonlyArrayEmpty(values)) return [];
  return arithmetic(
    "div",
    total(values, call),
    [AtomicValue.integer(BigInt(values.length))],
    call.ctx.dyn.implicitTimezone,
    call.offset,
  );
};

/** The primitive types besides numbers, strings and durations whose values have an order. */
const orderedPrimitives: HashSet.HashSet<string> = /*#__PURE__*/ HashSet.make(
  "boolean",
  "date",
  "time",
  "dateTime",
  "hexBinary",
  "base64Binary",
);

/** The class of values `min` and `max` can compare with each other; `undefined` for a type with no order. */
const orderClass = (atomicType: AtomicType): string | undefined => {
  if (isNumericType(atomicType)) return "numeric";
  if (isStringLike(atomicType) || derivesFrom(atomicType, AtomicTypes.anyURI)) return "string";
  if (derivesFrom(atomicType, AtomicTypes.yearMonthDuration)) return "yearMonthDuration";
  if (derivesFrom(atomicType, AtomicTypes.dayTimeDuration)) return "dayTimeDuration";
  return HashSet.has(orderedPrimitives, atomicType.primitive) ? atomicType.primitive : undefined;
};

/** The numeric type numbers of these types are promoted to: the widest of decimal, float and double, or `undefined` when they need none. */
const promotion = (values: ReadonlyArray<AtomicValue>): AtomicType | undefined => {
  if (values.some((value) => value.type.primitive === "double")) return AtomicTypes.double;
  if (values.some((value) => value.type.primitive === "float")) return AtomicTypes.float;
  return undefined;
};

const extreme = (
  args: ReadonlyArray<Sequence>,
  call: Call,
  name: string,
  better: (c: number) => boolean,
): Sequence => {
  const raw = aggregated(args);
  const [first] = raw;
  if (first === undefined) return [];
  const cls = orderClass(first.type);
  if (cls === undefined || raw.some((atomicValue) => orderClass(atomicValue.type) !== cls))
    return raise(
      "FORG0006",
      `${name} cannot compare ${Array.dedupe(raw.map((atomicValue) => `xs:${atomicValue.type.name}`)).join(" and ")} values`,
      call.offset,
    );
  const target = cls === "numeric" ? promotion(raw) : undefined;
  const mixedStrings =
    cls === "string" &&
    raw.some((atomicValue) => !derivesFrom(atomicValue.type, AtomicTypes.anyURI));
  const values = raw.map((atomicValue) =>
    target !== undefined && atomicValue.type.primitive !== target.primitive
      ? castAtomic(atomicValue, target)
      : mixedStrings && derivesFrom(atomicValue.type, AtomicTypes.anyURI)
        ? AtomicValue.string(atomicString(atomicValue))
        : atomicValue,
  );
  const nan = values.find((value) => Predicate.isNumber(value.value) && Number.isNaN(value.value));
  if (nan !== undefined) return [nan];
  const collation = collationArg(args, 1, call);
  const best = Array.reduce(values.slice(1), values[0] ?? first, (acc, value) =>
    better(orderAtomic(value, acc, call.ctx.dyn.implicitTimezone, collation.compare, call.offset))
      ? value
      : acc,
  );
  return [best];
};

const aggregates: ReadonlyArray<BuiltinSpec> = [
  { name: "fn:sum", params: ["xs:anyAtomicType*"], result: "xs:anyAtomicType", impl: sum },
  {
    name: "fn:sum",
    params: ["xs:anyAtomicType*", "xs:anyAtomicType?"],
    result: "xs:anyAtomicType?",
    impl: sum,
  },
  { name: "fn:avg", params: ["xs:anyAtomicType*"], result: "xs:anyAtomicType?", impl: average },
  ...(["fn:min", "fn:max"] as const).flatMap((name): ReadonlyArray<BuiltinSpec> => {
    const better = name === "fn:min" ? (code: number) => code < 0 : (code: number) => code > 0;
    const impl: BuiltinSpec["impl"] = (args, call) => extreme(args, call, name, better);
    return [
      { name, params: ["xs:anyAtomicType*"], result: "xs:anyAtomicType?", impl },
      { name, params: ["xs:anyAtomicType*", "xs:string"], result: "xs:anyAtomicType?", impl },
    ];
  }),
];

// -----------------------------------------------------------------------------
// math:
// -----------------------------------------------------------------------------

const ofDouble = (name: string, transform: (x: number) => number): BuiltinSpec => ({
  name,
  params: ["xs:double?"],
  result: "xs:double?",
  impl: (args) => {
    const atomicValue = optionalAtom(arg(args, 0));
    return atomicValue === undefined ? [] : [AtomicValue.double(transform(toNumber(atomicValue)))];
  },
});

/** `math:pow`, with IEEE 754-2008's `pow` where JavaScript differs: `1` to any power, and `-1` to an infinite one, is 1. */
const power = (left: number, right: number): number =>
  left === 1 || (left === -1 && (right === Infinity || right === -Infinity))
    ? 1
    : Math.pow(left, right);

const math: ReadonlyArray<BuiltinSpec> = [
  {
    name: "math:pi",
    params: [],
    result: "xs:double",
    impl: () => [AtomicValue.double(Math.PI)],
  },
  ofDouble("math:exp", Math.exp),
  ofDouble("math:exp10", (xValue) => Math.pow(10, xValue)),
  ofDouble("math:log", Math.log),
  ofDouble("math:log10", Math.log10),
  ofDouble("math:sqrt", Math.sqrt),
  ofDouble("math:sin", Math.sin),
  ofDouble("math:cos", Math.cos),
  ofDouble("math:tan", Math.tan),
  ofDouble("math:asin", Math.asin),
  ofDouble("math:acos", Math.acos),
  ofDouble("math:atan", Math.atan),
  {
    name: "math:pow",
    params: ["xs:double?", "xs:numeric"],
    result: "xs:double?",
    impl: (args) => {
      const atomicValue = optionalAtom(arg(args, 0));
      return atomicValue === undefined
        ? []
        : [AtomicValue.double(power(toNumber(atomicValue), toNumber(atomOf(arg(args, 1)))))];
    },
  },
  {
    name: "math:atan2",
    params: ["xs:double", "xs:double"],
    result: "xs:double",
    impl: (args) => [
      AtomicValue.double(
        Math.atan2(toNumber(atomOf(arg(args, 0))), toNumber(atomOf(arg(args, 1)))),
      ),
    ],
  },
];

// -----------------------------------------------------------------------------
// fn:random-number-generator
// -----------------------------------------------------------------------------

/** `map(xs:string, item())`, the type of a generator. */
const mapType: SeqType = {
  item: {
    kind: "map",
    key: AtomicTypes.string,
    value: { item: { kind: "item" }, min: 1, max: 1, text: "item()" },
  },
  min: 1,
  max: 1,
  text: "map(xs:string, item())",
};

/** A 32-bit hash of a string (FNV-1a). */
const hash = (text: string): number =>
  Array.reduce(Array.fromIterable(text), 0x811c9dc5, (h, character) =>
    Math.imul(h ^ (character.codePointAt(0) ?? 0), 0x01000193),
  ) >>> 0;

/** The next state of a 32-bit generator (mulberry32), and the number in [0, 1) it gives. */
const step = (state: number): readonly [number, number] => {
  const next = (state + 0x6d2b79f5) >>> 0;
  const t1 = Math.imul(next ^ (next >>> 15), next | 1);
  const t2 = t1 ^ (t1 + Math.imul(t1 ^ (t1 >>> 7), t1 | 61));
  return [next, ((t2 ^ (t2 >>> 14)) >>> 0) / 4294967296];
};

/** A permutation of `items` drawn from the generator at `state`: the items sorted by a random key each. */
const permute = (items: Sequence, state: number): Sequence => {
  const [, keyed] = Array.mapAccum(items, state, (result, item) => {
    const [next, key] = step(result);
    return [next, [key, item] as const];
  });
  return Array.sort(
    keyed,
    Order.mapInput(Order.Number, ([key]: readonly [number, Item]) => key),
  ).map(([, item]) => item);
};

/** The map `fn:random-number-generator` returns for a generator state. */
const generator = (state: number): MapItem => {
  const [next, number] = step(state);
  return MapItem.empty
    .set(AtomicValue.string("number"), [AtomicValue.double(number)])
    .set(AtomicValue.string("next"), [
      new Closure(Option.none(), { params: [], result: mapType }, () => [generator(next)]),
    ])
    .set(AtomicValue.string("permute"), [
      new Closure(Option.none(), { params: [anySequence], result: anySequence }, (args) =>
        permute(arg(args, 0), next),
      ),
    ]);
};

const random: ReadonlyArray<BuiltinSpec> = [
  {
    name: "fn:random-number-generator",
    params: [],
    result: "map(xs:string, item())",
    impl: (_, call) => [generator(hash(call.ctx.dyn.currentDateTime))],
  },
  {
    name: "fn:random-number-generator",
    params: ["xs:anyAtomicType?"],
    result: "map(xs:string, item())",
    impl: (args, call) => {
      const seed = optionalAtom(arg(args, 0));
      return [
        generator(hash(seed === undefined ? call.ctx.dyn.currentDateTime : atomicString(seed))),
      ];
    },
  },
];

/** The numeric, aggregate and `math:` functions. */
export const numerics: ReadonlyArray<BuiltinSpec> = [
  ofNumber("fn:abs", absolute),
  ofNumber("fn:ceiling", (atomicValue) => roundNumber(atomicValue, "ceil", 0)),
  ofNumber("fn:floor", (atomicValue) => roundNumber(atomicValue, "floor", 0)),
  ...rounding("fn:round", "half-ceil"),
  ...rounding("fn:round-half-to-even", "half-even"),
  ...aggregates,
  ...math,
  ...random,
];
