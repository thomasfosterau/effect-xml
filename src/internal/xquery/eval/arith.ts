/**
 * Arithmetic (XPath 3.1 §3.5): `+`, `-`, `*`, `div`, `idiv`, `mod` and the
 * unary operators, on numbers with type promotion, and on dates, times and
 * durations (F&O 3.1 §8 and §9.6–9.8).
 *
 * Integers are `bigint` and never overflow; decimals are `BigDecimal`, and a
 * quotient that doesn't terminate is kept to 18 fractional digits (more if
 * an operand has more), as F&O lets an implementation choose.
 */
import * as BigDecimal from "effect/BigDecimal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { AtomicValue } from "../atomic.ts";
import { atomize, type Sequence } from "../item.ts";
import { AtomicTypes, derivesFrom, isNumericType, type AtomicType } from "../types.ts";
import { castAtomic, toDecimal, toNumber } from "./cast.ts";
import { raise, unwrap } from "./raise.ts";
import {
  daysInMonth,
  durationInRange,
  durationOf,
  durationValue,
  formatParts,
  isDuration,
  isTemporal,
  partsAt,
  partsOf,
  timelineSeconds,
  type DateTimeParts,
} from "./temporal.ts";

/** An arithmetic operator. */
export type ArithOp = "+" | "-" | "*" | "div" | "idiv" | "mod";

type Kind = "integer" | "decimal" | "float" | "double";

const kindOf = (atomicType: AtomicType): Kind =>
  atomicType.primitive === "double"
    ? "double"
    : atomicType.primitive === "float"
      ? "float"
      : derivesFrom(atomicType, AtomicTypes.integer)
        ? "integer"
        : "decimal";

const ranks: Readonly<Record<Kind, number>> = { integer: 0, decimal: 1, float: 2, double: 3 };

const promoted = (left: AtomicType, right: AtomicType): Kind => {
  const [firstKind, secondKind] = [kindOf(left), kindOf(right)];
  return ranks[firstKind] >= ranks[secondKind] ? firstKind : secondKind;
};

const divByZero = (offset?: number): never => raise("FOAR0001", "division by zero", offset);

/** The decimal scale a non-terminating quotient is kept to. */
const QUOTIENT_SCALE = 18;

const decimalDivide = (
  firstBigDecimal: BigDecimal.BigDecimal,
  secondBigDecimal: BigDecimal.BigDecimal,
  offset?: number,
): BigDecimal.BigDecimal => {
  if (BigDecimal.isZero(secondBigDecimal)) return divByZero(offset);
  const orElse = Option.getOrElse(BigDecimal.divide(firstBigDecimal, secondBigDecimal), () =>
    divByZero(offset),
  );
  const scale = Math.max(QUOTIENT_SCALE, firstBigDecimal.scale, secondBigDecimal.scale);
  return BigDecimal.normalize(orElse).scale > scale
    ? BigDecimal.round(orElse, { scale, mode: "half-even" })
    : orElse;
};

const integerOf = (bigDecimal: BigDecimal.BigDecimal): bigint => {
  const truncateResult = BigDecimal.truncate(bigDecimal);
  return truncateResult.scale >= 0
    ? truncateResult.value / 10n ** BigInt(truncateResult.scale)
    : truncateResult.value * 10n ** BigInt(-truncateResult.scale);
};

const integerArith = (
  op: ArithOp,
  xValue: bigint,
  yValue: bigint,
  offset?: number,
): AtomicValue => {
  if (op === "div")
    return AtomicValue.decimal(
      decimalDivide(BigDecimal.fromBigInt(xValue), BigDecimal.fromBigInt(yValue), offset),
    );
  if ((op === "idiv" || op === "mod") && yValue === 0n) return divByZero(offset);
  // Conditions, not a table of closures: this runs once per integer operation.
  return AtomicValue.integer(
    op === "+"
      ? xValue + yValue
      : op === "-"
        ? xValue - yValue
        : op === "*"
          ? xValue * yValue
          : op === "idiv"
            ? xValue / yValue
            : xValue % yValue,
  );
};

const decimalArith = (
  op: ArithOp,
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  offset?: number,
): AtomicValue => {
  const firstDecimal = toDecimal(firstAtomicValue, offset);
  const secondDecimal = toDecimal(secondAtomicValue, offset);
  if (op === "div") return AtomicValue.decimal(decimalDivide(firstDecimal, secondDecimal, offset));
  if ((op === "idiv" || op === "mod") && BigDecimal.isZero(secondDecimal)) return divByZero(offset);
  if (op === "idiv")
    return AtomicValue.integer(integerOf(decimalDivide(firstDecimal, secondDecimal, offset)));
  const results: Readonly<Record<"+" | "-" | "*" | "mod", () => BigDecimal.BigDecimal>> = {
    "+": () => BigDecimal.sum(firstDecimal, secondDecimal),
    "-": () => BigDecimal.subtract(firstDecimal, secondDecimal),
    "*": () => BigDecimal.multiply(firstDecimal, secondDecimal),
    mod: () => BigDecimal.remainderUnsafe(firstDecimal, secondDecimal),
  };
  return AtomicValue.decimal(BigDecimal.normalize(results[op]()));
};

const floatingArith = (
  op: ArithOp,
  kind: Kind,
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  offset?: number,
) => {
  // Promotion to xs:float rounds a decimal operand to single precision first.
  const rounded =
    kind === "float" ? Math.fround(toNumber(firstAtomicValue)) : toNumber(firstAtomicValue);
  const yValue =
    kind === "float" ? Math.fround(toNumber(secondAtomicValue)) : toNumber(secondAtomicValue);
  if (op === "idiv") {
    if (yValue === 0) return divByZero(offset);
    if (!Number.isFinite(rounded) || Number.isNaN(yValue))
      return raise("FOAR0002", "idiv of NaN or an infinity", offset);
    const truncated = Math.trunc(rounded / yValue);
    if (!Number.isFinite(truncated))
      return raise("FOAR0002", "the quotient of idiv overflows", offset);
    return AtomicValue.integer(BigInt(truncated));
  }
  const results: Readonly<Record<Exclude<ArithOp, "idiv">, () => number>> = {
    "+": () => rounded + yValue,
    "-": () => rounded - yValue,
    "*": () => rounded * yValue,
    div: () => rounded / yValue,
    mod: () => rounded % yValue,
  };
  const result = results[op]();
  return kind === "float" ? AtomicValue.float(result) : AtomicValue.double(result);
};

/** Arithmetic on two numbers, after promotion to their common type. */
const numericArith = (
  op: ArithOp,
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  offset?: number,
): AtomicValue => {
  const kind = promoted(firstAtomicValue.type, secondAtomicValue.type);
  if (
    kind === "integer" &&
    Predicate.isBigInt(firstAtomicValue.value) &&
    Predicate.isBigInt(secondAtomicValue.value)
  )
    return integerArith(op, firstAtomicValue.value, secondAtomicValue.value, offset);
  if (kind === "integer" || kind === "decimal")
    return decimalArith(op, firstAtomicValue, secondAtomicValue, offset);
  return floatingArith(op, kind, firstAtomicValue, secondAtomicValue, offset);
};

// -----------------------------------------------------------------------------
// Dates, times and durations
// -----------------------------------------------------------------------------

const YM = AtomicTypes.yearMonthDuration;
const DT = AtomicTypes.dayTimeDuration;

const noArith = (
  op: ArithOp,
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  offset?: number,
): never =>
  raise(
    "XPTY0004",
    `xs:${firstAtomicValue.type.name} ${op} xs:${secondAtomicValue.type.name} is not defined`,
    offset,
  );

/** A duration times or divided by a number (months rounded half up, as F&O §8.2.3 says). */
const scaleDuration = (
  op: ArithOp,
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  offset?: number,
): AtomicValue => {
  const factor = toNumber(secondAtomicValue);
  if (Number.isNaN(factor)) return raise("FOCA0005", "a duration cannot be scaled by NaN", offset);
  if (op === "div" && factor === 0) return raise("FODT0002", "a duration divided by zero", offset);
  if (!Number.isFinite(op === "div" ? 1 / factor : factor))
    return raise("FODT0002", "a duration scaled by an infinity", offset);
  const parts = durationOf(firstAtomicValue);
  if (op === "div" && !Number.isFinite(factor))
    return durationValue(firstAtomicValue.type === YM ? YM : DT, {
      months: 0n,
      seconds: BigDecimal.fromBigInt(0n),
    });
  const by = toDecimal(secondAtomicValue, offset);
  const apply = (bigDecimal: BigDecimal.BigDecimal) =>
    op === "div" ? decimalDivide(bigDecimal, by, offset) : BigDecimal.multiply(bigDecimal, by);
  if (firstAtomicValue.type === YM) {
    const months = BigDecimal.round(apply(BigDecimal.fromBigInt(parts.months)), {
      scale: 0,
      mode: "half-ceil",
    });
    return durationValue(YM, { months: integerOf(months), seconds: BigDecimal.fromBigInt(0n) });
  }
  return durationValue(DT, { months: 0n, seconds: apply(parts.seconds) });
};

const durationArith = (
  op: ArithOp,
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  offset?: number,
): AtomicValue => {
  const same =
    firstAtomicValue.type === secondAtomicValue.type &&
    (firstAtomicValue.type === YM || firstAtomicValue.type === DT);
  if (!same) return noArith(op, firstAtomicValue, secondAtomicValue, offset);
  const [firstDurationParts, secondDurationParts] = [
    durationOf(firstAtomicValue),
    durationOf(secondAtomicValue),
  ];
  if (op === "div") {
    const [firstBigDecimal, secondBigDecimal] =
      firstAtomicValue.type === YM
        ? [
            BigDecimal.fromBigInt(firstDurationParts.months),
            BigDecimal.fromBigInt(secondDurationParts.months),
          ]
        : [firstDurationParts.seconds, secondDurationParts.seconds];
    return AtomicValue.decimal(decimalDivide(firstBigDecimal, secondBigDecimal, offset));
  }
  if (op !== "+" && op !== "-") return noArith(op, firstAtomicValue, secondAtomicValue, offset);
  const scale = op === "+" ? 1n : -1n;
  return durationValue(firstAtomicValue.type, {
    months: firstDurationParts.months + scale * secondDurationParts.months,
    seconds:
      scale > 0n
        ? BigDecimal.sum(firstDurationParts.seconds, secondDurationParts.seconds)
        : BigDecimal.subtract(firstDurationParts.seconds, secondDurationParts.seconds),
  });
};

/** Add months to a date, keeping the day within the month it lands in. */
const addMonths = (dateTimeParts: DateTimeParts, months: bigint): DateTimeParts => {
  const total = dateTimeParts.year * 12n + BigInt(dateTimeParts.month - 1) + months;
  const year = total >= 0n ? total / 12n : -((-total + 11n) / 12n);
  const month = Number(total - year * 12n) + 1;
  return {
    ...dateTimeParts,
    year,
    month,
    day: Math.min(dateTimeParts.day, daysInMonth(year, month)),
  };
};

const temporalPlus = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  negate: boolean,
  offset?: number,
): AtomicValue => {
  const orElse = Option.getOrElse(partsOf(firstAtomicValue), () =>
    noArith("+", firstAtomicValue, secondAtomicValue, offset),
  );
  const parts = durationOf(secondAtomicValue);
  const primitive = AtomicTypes[firstAtomicValue.type.primitive];
  if (secondAtomicValue.type === YM) {
    if (primitive === AtomicTypes.time)
      return noArith("+", firstAtomicValue, secondAtomicValue, offset);
    return new AtomicValue(
      primitive,
      formatParts(primitive, addMonths(orElse, negate ? -parts.months : parts.months)),
    );
  }
  if (secondAtomicValue.type !== DT)
    return noArith("+", firstAtomicValue, secondAtomicValue, offset);
  const seconds = negate ? BigDecimal.negate(parts.seconds) : parts.seconds;
  const moved = partsAt(
    BigDecimal.sum(timelineSeconds({ ...orElse, tz: orElse.tz ?? 0 }, 0), seconds),
    orElse.tz,
  );
  const keep =
    primitive === AtomicTypes.time ? { ...moved, year: 1972n, month: 12, day: 31 } : moved;
  return new AtomicValue(primitive, formatParts(primitive, keep));
};

const temporalMinus = (
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  implicit: number,
  offset?: number,
): AtomicValue => {
  if (
    firstAtomicValue.type.primitive !== secondAtomicValue.type.primitive ||
    !["dateTime", "date", "time"].includes(firstAtomicValue.type.primitive)
  )
    return noArith("-", firstAtomicValue, secondAtomicValue, offset);
  const [firstOption, secondOption] = [partsOf(firstAtomicValue), partsOf(secondAtomicValue)];
  if (Option.isNone(firstOption) || Option.isNone(secondOption))
    return noArith("-", firstAtomicValue, secondAtomicValue, offset);
  const seconds = BigDecimal.subtract(
    timelineSeconds(firstOption.value, implicit),
    timelineSeconds(secondOption.value, implicit),
  );
  const difference = { months: 0n, seconds };
  // A difference beyond the supported durations is a date and time overflow, not a duration one.
  if (!durationInRange(difference))
    return raise("FODT0001", "the difference of two dates is beyond the supported range", offset);
  return durationValue(DT, difference);
};

const isScalable = (atomicType: AtomicType): boolean => atomicType === YM || atomicType === DT;

const isDateOrTime = (atomicType: AtomicType): boolean =>
  atomicType.primitive === "dateTime" ||
  atomicType.primitive === "date" ||
  atomicType.primitive === "time";

/** Arithmetic where an operand is a date, time or duration. */
const temporalArith = (
  op: ArithOp,
  firstAtomicValue: AtomicValue,
  secondAtomicValue: AtomicValue,
  implicit: number,
  offset?: number,
) => {
  const [da, db] = [isDuration(firstAtomicValue.type), isDuration(secondAtomicValue.type)];
  if (da && db) return durationArith(op, firstAtomicValue, secondAtomicValue, offset);
  // Only xs:yearMonthDuration and xs:dayTimeDuration scale (F&O 3.1 §8.2.3, §8.2.4).
  if (
    isScalable(firstAtomicValue.type) &&
    isNumericType(secondAtomicValue.type) &&
    (op === "*" || op === "div")
  )
    return scaleDuration(op, firstAtomicValue, secondAtomicValue, offset);
  if (isScalable(secondAtomicValue.type) && isNumericType(firstAtomicValue.type) && op === "*")
    return scaleDuration(op, secondAtomicValue, firstAtomicValue, offset);
  // Durations are added to and subtracted from dateTimes, dates and times only (§9.7).
  if (isDateOrTime(firstAtomicValue.type) && db && (op === "+" || op === "-"))
    return temporalPlus(firstAtomicValue, secondAtomicValue, op === "-", offset);
  if (da && isDateOrTime(secondAtomicValue.type) && op === "+")
    return temporalPlus(secondAtomicValue, firstAtomicValue, false, offset);
  if (isTemporal(firstAtomicValue.type) && isTemporal(secondAtomicValue.type) && op === "-")
    return temporalMinus(firstAtomicValue, secondAtomicValue, implicit, offset);
  return noArith(op, firstAtomicValue, secondAtomicValue, offset);
};

/** One operand of an arithmetic operator: empty, or one atomic value with `xs:untypedAtomic` cast to `xs:double`. */
const operand = (sequence: Sequence, offset?: number): AtomicValue | undefined => {
  const atoms = unwrap(atomize(sequence), offset);
  if (atoms.length > 1)
    return raise("XPTY0004", "an arithmetic operand must be a single value", offset);
  const [atomicValue] = atoms;
  return atomicValue !== undefined && atomicValue.type === AtomicTypes.untypedAtomic
    ? castAtomic(atomicValue, AtomicTypes.double, undefined, offset)
    : atomicValue;
};

/** An arithmetic expression's value: empty if either operand is. */
export const arithmetic = (
  op: ArithOp,
  left: Sequence,
  right: Sequence,
  implicitTimezone: number,
  offset?: number,
): Sequence => {
  const firstAtomicValue = operand(left, offset);
  const secondAtomicValue = operand(right, offset);
  if (firstAtomicValue === undefined || secondAtomicValue === undefined) return [];
  if (isNumericType(firstAtomicValue.type) && isNumericType(secondAtomicValue.type))
    return [numericArith(op, firstAtomicValue, secondAtomicValue, offset)];
  return [temporalArith(op, firstAtomicValue, secondAtomicValue, implicitTimezone, offset)];
};

/** Unary minus or plus. */
export const unary = (op: "+" | "-", operandValue: Sequence, offset?: number): Sequence => {
  const atomicValue = operand(operandValue, offset);
  if (atomicValue === undefined) return [];
  if (!isNumericType(atomicValue.type))
    return raise("XPTY0004", `unary ${op} needs a number, not xs:${atomicValue.type.name}`, offset);
  if (op === "+") return [atomicValue];
  const value = atomicValue.value;
  if (Predicate.isBigInt(value)) return [AtomicValue.integer(-value)];
  if (BigDecimal.isBigDecimal(value)) return [AtomicValue.decimal(BigDecimal.negate(value))];
  return [
    atomicValue.type.primitive === "float"
      ? AtomicValue.float(-toNumber(atomicValue))
      : AtomicValue.double(-toNumber(atomicValue)),
  ];
};
