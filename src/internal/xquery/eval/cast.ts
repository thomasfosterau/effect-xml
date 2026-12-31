/**
 * Casting between atomic types (F&O 3.1 §19): `cast as`, `castable as`,
 * the constructor functions, and the conversions the function conversion
 * rules and general comparisons make.
 *
 * A cast from a string (or `xs:untypedAtomic`) reads the lexical form with
 * the model's `fromLexical`; a cast to a string type writes the canonical
 * form; every other cast converts between primitive types here, then
 * restricts to the target type by reading the primitive value's canonical
 * form back as the target (so a derived type's facets are checked once, by
 * the XSD datatypes).
 */
import { maybe } from "../../optional.ts";
import * as BigDecimal from "effect/BigDecimal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { AtomicValue, atomicString, fromLexical } from "../atomic.ts";
import { AtomicTypes, derivesFrom, isNumericType, type AtomicType } from "../types.ts";
import { raise, unwrap } from "./raise.ts";
import {
  checkDateRange,
  durationInRange,
  durationOf,
  durationValue,
  formatParts,
  isTemporal,
  partsOf,
} from "./temporal.ts";

/** Resolves a namespace prefix for a cast to `xs:QName` (`""` for the default namespace). */
export type PrefixResolver = (prefix: string) => string | undefined;

/** Whether a type is `xs:string` or derived from it, or `xs:untypedAtomic`: a cast from it reads a lexical form. */
export const isStringLike = (type: AtomicType): boolean =>
  type === AtomicTypes.untypedAtomic || derivesFrom(type, AtomicTypes.string);

const cannotCast = (from: AtomicType, to: AtomicType, offset: number | undefined): never =>
  raise("XPTY0004", `an xs:${from.name} cannot be cast to xs:${to.name}`, offset);

/** A numeric value as a JavaScript number. */
export const toNumber = (value: AtomicValue): number => {
  const valueValue = value.value;
  if (Predicate.isNumber(valueValue)) return valueValue;
  if (Predicate.isBigInt(valueValue)) return Number(valueValue);
  if (BigDecimal.isBigDecimal(valueValue)) return BigDecimal.toNumberUnsafe(valueValue);
  return Predicate.isBoolean(valueValue) ? (valueValue ? 1 : 0) : Number.NaN;
};

/** A numeric (or boolean) value as an exact decimal; `err:FOCA0002` for NaN and the infinities. */
export const toDecimal = (value: AtomicValue, offset?: number): BigDecimal.BigDecimal => {
  const valueValue = value.value;
  if (BigDecimal.isBigDecimal(valueValue)) return valueValue;
  if (Predicate.isBigInt(valueValue)) return BigDecimal.fromBigInt(valueValue);
  if (Predicate.isBoolean(valueValue)) return BigDecimal.fromBigInt(valueValue ? 1n : 0n);
  const count = toNumber(value);
  if (!Number.isFinite(count))
    return raise("FOCA0002", `${atomicString(value)} cannot be cast to xs:decimal`, offset);
  return Option.getOrElse(BigDecimal.fromString(String(count)), () => BigDecimal.fromBigInt(0n));
};

/**
 * The exact value of a finite double (a float is one), as a decimal: the
 * binary fraction written out in full, so `0.1e0` is not `0.1`.
 */
export const exactDecimal = (count: number): BigDecimal.BigDecimal => {
  if (Number.isInteger(count) && Math.abs(count) < 2 ** 53)
    return BigDecimal.fromBigInt(BigInt(count));
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, count);
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const mantissa = exponent === 0 ? fraction : fraction | (1n << 52n);
  const power = (exponent === 0 ? 1 : exponent) - 1075;
  const magnitude =
    power >= 0
      ? BigDecimal.fromBigInt(mantissa << BigInt(power))
      : // m × 2^-k = m × 5^k / 10^k, exactly.
        BigDecimal.make(mantissa * 5n ** BigInt(-power), -power);
  return bits >> 63n === 1n ? BigDecimal.negate(magnitude) : magnitude;
};

/** A numeric (or boolean) value truncated to an integer; `err:FOCA0002` for NaN and the infinities. */
const toInteger = (value: AtomicValue, offset?: number): bigint => {
  const valueValue = value.value;
  if (Predicate.isBigInt(valueValue)) return valueValue;
  const bigDecimal = BigDecimal.truncate(toDecimal(value, offset));
  return bigDecimal.scale >= 0
    ? bigDecimal.value / 10n ** BigInt(bigDecimal.scale)
    : bigDecimal.value * 10n ** BigInt(-bigDecimal.scale);
};

const numericTarget = (value: AtomicValue, target: AtomicType, offset?: number): AtomicValue => {
  if (target === AtomicTypes.double) return AtomicValue.double(toNumber(value));
  if (target === AtomicTypes.float) return AtomicValue.float(toNumber(value));
  if (target === AtomicTypes.boolean) {
    const count = toNumber(value);
    return AtomicValue.boolean(count !== 0 && !Number.isNaN(count));
  }
  if (derivesFrom(target, AtomicTypes.integer))
    return AtomicValue.integer(toInteger(value, offset));
  // F&O 3.1 §19.1 casting a float or double keeps its exact value (the
  // arbitrary-precision decimals of this implementation can), so the decimal
  // is the same map key (§17.1.1) as the float or double it came from.
  const valueValue = value.value;
  if (Predicate.isNumber(valueValue) && Number.isFinite(valueValue))
    return AtomicValue.decimal(exactDecimal(valueValue));
  return AtomicValue.decimal(toDecimal(value, offset));
};

/** Which temporal types a temporal type may be cast to (F&O 3.1 §19.1, the casting table). */
const temporalTargets = (from: string): ReadonlyArray<string> =>
  from === "dateTime"
    ? ["dateTime", "date", "time", "gYearMonth", "gYear", "gMonthDay", "gDay", "gMonth"]
    : from === "date"
      ? ["dateTime", "date", "gYearMonth", "gYear", "gMonthDay", "gDay", "gMonth"]
      : [from];

const temporalTarget = (value: AtomicValue, target: AtomicType, offset?: number): AtomicValue => {
  const allowed = temporalTargets(value.type.primitive);
  if (!allowed.includes(target.primitive)) return cannotCast(value.type, target, offset);
  const parts = Option.getOrElse(partsOf(value), () => cannotCast(value.type, target, offset));
  const fromDate = value.type.primitive === "date";
  return new AtomicValue(
    AtomicTypes[target.primitive],
    formatParts(AtomicTypes[target.primitive], fromDate ? { ...parts, hour: 0, minute: 0 } : parts),
  );
};

const isBinary = (atomicType: AtomicType): boolean =>
  atomicType.primitive === "hexBinary" || atomicType.primitive === "base64Binary";

/** A cast between primitive types (or to an integer type), the value's type not being string-like. */
const castPrimitive = (value: AtomicValue, target: AtomicType, offset?: number): AtomicValue => {
  const from = value.type;
  const numericSource = isNumericType(from) || from === AtomicTypes.boolean;
  if (numericSource && (isNumericType(target) || target === AtomicTypes.boolean))
    return numericTarget(value, target, offset);
  if (from.primitive === "duration" && target.primitive === "duration")
    return durationValue(target, durationOf(value));
  if (isTemporal(from) && isTemporal(target)) return temporalTarget(value, target, offset);
  if (isBinary(from) && isBinary(target))
    return new AtomicValue(AtomicTypes[target.primitive], value.value);
  if (from.primitive === target.primitive)
    return new AtomicValue(AtomicTypes[target.primitive], value.value);
  return cannotCast(from, target, offset);
};

/** Whether a string is a valid `xs:anyURI` under XML Schema 1.0: escapes are well formed and a scheme, if any, is a scheme. */
const isAnyUri = (text: string): boolean => {
  const scheme = /^([^/?#:]*):/.exec(text)?.[1];
  return (
    !/%(?![0-9A-Fa-f]{2})/.test(text) &&
    (scheme === undefined || /^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme))
  );
};

/** `err:FODT0001` / `err:FODT0002` when a date or duration is beyond the range this implementation supports. */
const checkRange = (value: AtomicValue, offset?: number): void => {
  const type = value.type;
  if (type.primitive === "duration") {
    if (!durationInRange(durationOf(value)))
      raise(
        "FODT0002",
        `the duration ${String(value.value)} is beyond the supported range`,
        offset,
      );
  } else if (
    type.primitive === "dateTime" ||
    type.primitive === "date" ||
    type.primitive === "gYearMonth" ||
    type.primitive === "gYear"
  ) {
    const parts = partsOf(value);
    if (Option.isSome(parts)) checkDateRange(parts.value, offset);
  }
};

/** A dateTime or time with the end of the day (`24:00:00`) written as the start of the next (XSD 1.1 §3.3.7). */
const canonicalMidnight = (value: AtomicValue, text: string): AtomicValue => {
  const type = value.type;
  if ((type.primitive !== "dateTime" && type.primitive !== "time") || !text.includes("24:"))
    return value;
  return Option.match(partsOf(value), {
    onNone: () => value,
    onSome: (parts) => new AtomicValue(type, formatParts(type, parts)),
  });
};

/**
 * A value read from a lexical form in its canonical form, or `err:FODT0001` /
 * `err:FODT0002` when it is a date or duration beyond the range this
 * implementation supports, or `err:FORG0001` for an `xs:anyURI` that is not a
 * URI reference.
 */
const checked = (value: AtomicValue, offset?: number): AtomicValue => {
  const text = value.value;
  if (!Predicate.isString(text)) return value;
  if (derivesFrom(value.type, AtomicTypes.anyURI)) {
    if (!isAnyUri(text))
      raise("FORG0001", `"${text}" is not a valid xs:${value.type.name}`, offset);
    return value;
  }
  const canonical = canonicalMidnight(value, text);
  // A shorter form cannot hold a year or an amount beyond the range.
  if (text.length >= 10) checkRange(canonical, offset);
  return canonical;
};

/** The lexical form `lexical` read as `target`. */
const read = (
  target: AtomicType,
  lexical: string,
  resolve: PrefixResolver | undefined,
  offset?: number,
): AtomicValue =>
  checked(unwrap(fromLexical(target, lexical, maybe("resolve", resolve)), offset), offset);

/** The primitive type a cast goes through before restricting to `target`. */
const via = (target: AtomicType): AtomicType =>
  derivesFrom(target, AtomicTypes.integer)
    ? AtomicTypes.integer
    : target.primitive === "duration" || target === AtomicTypes.dateTimeStamp
      ? target
      : AtomicTypes[target.primitive];

/**
 * Cast an atomic value to `target`: `err:XPTY0004` when the types can't be
 * cast between, `err:FORG0001` when the value isn't valid for the target,
 * `err:FOCA0002` for a float or double that has no decimal value, and
 * `err:XPST0080` for the abstract types.
 */
export const castAtomic = (
  value: AtomicValue,
  target: AtomicType,
  resolve?: PrefixResolver,
  offset?: number,
): AtomicValue => {
  const from = value.type;
  if (target === AtomicTypes.anyAtomicType || target === AtomicTypes.NOTATION)
    return raise("XPST0080", `xs:${target.name} is abstract`, offset);
  if (from === target) return value;
  if (isStringLike(from)) {
    return read(target, String(value.value), resolve, offset);
  }
  if (target === AtomicTypes.untypedAtomic) return AtomicValue.untypedAtomic(atomicString(value));
  if (derivesFrom(target, AtomicTypes.string))
    return read(target, atomicString(value), resolve, offset);
  if (target === AtomicTypes.anyURI || from === AtomicTypes.anyURI)
    return cannotCast(from, target, offset);
  const primitive = castPrimitive(value, via(target), offset);
  return primitive.type === target
    ? primitive
    : read(target, atomicString(primitive), resolve, offset);
};
