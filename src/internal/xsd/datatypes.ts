/**
 * XML Schema datatypes (XSD 1.0 Part 2): the built-in types, the constraining
 * facets, lists and unions, compiled into checkers that turn a lexical form
 * into a typed value or say why they can't.
 *
 * Values: `boolean` is a boolean, `decimal` a `BigDecimal`, `integer` and the
 * unbounded or 64-bit integer types a `bigint`, `int` and the smaller integer
 * types and `float` / `double` a `number`, the binary types a `Uint8Array`, a
 * list an array of its items, and every other type (strings, dates, times,
 * durations, URIs) its whitespace-normalized lexical form. A `QName` is its
 * expanded name in Clark notation.
 */
import { Parser } from "@thomasfosterau/effect-parse";
import * as Array from "effect/Array";
import * as BigDecimal from "effect/BigDecimal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import { isValidName, isValidNCName } from "../../Name.ts";
import { builtin, clark, type Facets } from "../../Xsd/Model.ts";
import { Name as NameGrammar, Nmtoken } from "../names.ts";
import { quote } from "../quote.ts";
import { compilePattern } from "./regex.ts";
import type { SimpleValue } from "../../Xsd/Value.ts";
import { maybe } from "../optional.ts";

export type { SimpleValue };

/** How values of a type are represented, and so how they are compared. */
export type Kind =
  | "string"
  | "boolean"
  | "decimal"
  | "integer"
  | "number"
  | "binary"
  | "temporal"
  | "duration"
  | "qname"
  | "list"
  | "union";

export type WhiteSpace = "preserve" | "replace" | "collapse";

/** What a value means to identity: an `ID`, a reference to one, or a list of references. */
export type Identity = "ID" | "IDREF" | "IDREFS" | "none";

/** Resolves a namespace prefix (`""`: the default namespace) in the value's context. */
export interface ValueContext {
  readonly resolve: (prefix: string) => string | undefined;
}

/** A compiled simple type. */
export interface SimpleChecker {
  readonly kind: Kind;
  readonly whiteSpace: WhiteSpace;
  readonly identity: Identity;
  /**
   * The local name of the primitive type an atomic type derives from (`decimal`
   * for `int`, `string` for `token`); `list` or `union` for those. Values of
   * different primitive types are never equal.
   */
  readonly primitive: string;
  /** For a list, its item type; for a union, its member types. */
  readonly item?: SimpleChecker;
  readonly members?: ReadonlyArray<SimpleChecker>;
  /** The most derived enumeration, as lexical forms. */
  readonly enumeration?: ReadonlyArray<string>;
  /** Check an already whitespace-normalized lexical form. */
  readonly check: (normalized: string, context: ValueContext) => Result.Result<SimpleValue, string>;
  /** Compare two values of this type: `None` when they are incomparable. */
  readonly compare: (a: SimpleValue, b: SimpleValue) => Option.Option<-1 | 0 | 1>;
}

/** Normalize whitespace as the `whiteSpace` facet says. */
export const normalize = (text: string, ws: WhiteSpace): string =>
  ws === "preserve"
    ? text
    : ws === "replace"
      ? controls.test(text)
        ? text.replace(/[\t\n\r]/g, " ")
        : text
      : uncollapsed.test(text)
        ? text.replace(/[\t\n\r ]+/g, " ").replace(/^ | $/g, "")
        : text;

// Most values are already normalized: testing first spares building a copy of each.
const controls = /[\t\n\r]/;
const uncollapsed = /[\t\n\r]|^ | $| {2}/;

/** The typed value of a raw lexical form. */
export const decode = (
  checker: SimpleChecker,
  raw: string,
  context: ValueContext,
): Result.Result<SimpleValue, string> => checker.check(normalize(raw, checker.whiteSpace), context);

const noContext: ValueContext = { resolve: () => undefined };

// -----------------------------------------------------------------------------
// Comparison
// -----------------------------------------------------------------------------

const sign = (count: number): -1 | 0 | 1 => (count < 0 ? -1 : count > 0 ? 1 : 0);

const incomparable = (): Option.Option<-1 | 0 | 1> => Option.none();

const compareNumbers = (left: SimpleValue, right: SimpleValue): Option.Option<-1 | 0 | 1> =>
  Predicate.isNumber(left) &&
  Predicate.isNumber(right) &&
  !Number.isNaN(left) &&
  !Number.isNaN(right)
    ? Option.some(sign(left - right))
    : Option.none();

const compareBigints = (left: SimpleValue, right: SimpleValue): Option.Option<-1 | 0 | 1> =>
  Predicate.isBigInt(left) && Predicate.isBigInt(right)
    ? Option.some(left < right ? -1 : left > right ? 1 : 0)
    : Option.none();

const compareDecimals = (left: SimpleValue, right: SimpleValue): Option.Option<-1 | 0 | 1> =>
  BigDecimal.isBigDecimal(left) && BigDecimal.isBigDecimal(right)
    ? Option.some(BigDecimal.Order(left, right))
    : Option.none();

/** Is this value a list (`xs:list`) value? */
export const isList = (simpleValue: SimpleValue): simpleValue is ReadonlyArray<SimpleValue> =>
  Array.isArray(simpleValue);

/** Equality of typed values (lists item by item, bytes byte by byte). */
export const equalValues = (left: SimpleValue, right: SimpleValue): boolean => {
  if (BigDecimal.isBigDecimal(left) && BigDecimal.isBigDecimal(right))
    return BigDecimal.equals(left, right);
  if (left instanceof Uint8Array && right instanceof Uint8Array)
    return left.length === right.length && left.every((byte, index) => byte === right[index]);
  if (isList(left) && isList(right))
    return (
      left.length === right.length &&
      left.every((simpleValue, index) => equalValues(simpleValue, right[index] ?? ""))
    );
  return (
    left === right ||
    (Predicate.isNumber(left) &&
      Predicate.isNumber(right) &&
      Number.isNaN(left) &&
      Number.isNaN(right))
  );
};

// -----------------------------------------------------------------------------
// Dates and times
// -----------------------------------------------------------------------------

const tz = "(?<tz>Z|[+-]\\d\\d:\\d\\d)?";
const year = "(?<y>-?(?:[1-9]\\d{4,}|\\d{4}))";
const time = "(?<h>\\d\\d):(?<mi>\\d\\d):(?<s>\\d\\d(?:\\.\\d+)?)";

/** The lexical pattern of each temporal type, by local name. */
interface TemporalPatterns {
  readonly [local: string]: RegExp;
}

const temporalPatterns: TemporalPatterns = {
  dateTime: new RegExp(`^${year}-(?<m>\\d\\d)-(?<d>\\d\\d)T${time}${tz}$`),
  time: new RegExp(`^${time}${tz}$`),
  date: new RegExp(`^${year}-(?<m>\\d\\d)-(?<d>\\d\\d)${tz}$`),
  gYearMonth: new RegExp(`^${year}-(?<m>\\d\\d)${tz}$`),
  gYear: new RegExp(`^${year}${tz}$`),
  gMonthDay: new RegExp(`^--(?<m>\\d\\d)-(?<d>\\d\\d)${tz}$`),
  gDay: new RegExp(`^---(?<d>\\d\\d)${tz}$`),
  gMonth: new RegExp(`^--(?<m>\\d\\d)${tz}$`),
};

interface Moment {
  /** Seconds on a proleptic timeline, before applying the timezone. */
  readonly seconds: number;
  /** The timezone offset in minutes, if there is one. */
  readonly offset: Option.Option<number>;
}

const isLeap = (yValue: number): boolean =>
  (yValue % 4 === 0 && yValue % 100 !== 0) || yValue % 400 === 0;

const daysInMonth = (yValue: number, size: number): number =>
  size === 2 ? (isLeap(yValue) ? 29 : 28) : [4, 6, 9, 11].includes(size) ? 30 : 31;

/** Days since 1970-01-01 of a proleptic Gregorian date (Hinnant's `days_from_civil`). */
const daysFromCivil = (y0: number, size: number, delta: number): number => {
  const difference = size <= 2 ? y0 - 1 : y0;
  const era = Math.floor(difference / 400);
  const yoe = difference - era * 400;
  const doy = Math.floor((153 * (size + (size > 2 ? -3 : 9)) + 2) / 5) + delta - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
};

const offsetOf = (zone: string | undefined): Result.Result<Option.Option<number>, string> => {
  if (zone === undefined) return Result.succeed(Option.none());
  if (zone === "Z") return Result.succeed(Option.some(0));
  const hours = Number(zone.slice(1, 3));
  const minutes = Number(zone.slice(4, 6));
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes > 0))
    return Result.fail(`the timezone ${zone} is out of range`);
  return Result.succeed(Option.some((zone.startsWith("-") ? -1 : 1) * (hours * 60 + minutes)));
};

/** The fields of a date / time, with the defaults that place a partial value on the timeline. */
interface Fields {
  readonly y: number;
  readonly m: number;
  readonly d: number;
  readonly h: number;
  readonly mi: number;
  readonly s: number;
}

const fieldsOf = (groups: Readonly<Record<string, string | undefined>>): Fields => ({
  // A leap year, and a month with 31 days, so every partial date is valid.
  y: Number(groups["y"] ?? "1972"),
  m: Number(groups["m"] ?? "12"),
  d: Number(groups["d"] ?? "1"),
  h: Number(groups["h"] ?? "0"),
  mi: Number(groups["mi"] ?? "0"),
  s: Number(groups["s"] ?? "0"),
});

const fieldError = (fields: Fields): Option.Option<string> => {
  if (fields.y === 0) return Option.some("there is no year 0000");
  if (fields.m < 1 || fields.m > 12) return Option.some(`there is no month ${fields.m}`);
  if (fields.d < 1 || fields.d > daysInMonth(fields.y, fields.m))
    return Option.some(`there is no day ${fields.d} in that month`);
  if (fields.h === 24 ? fields.mi !== 0 || fields.s !== 0 : fields.h > 23)
    return Option.some("the hour is out of range");
  if (fields.mi > 59 || fields.s >= 60)
    return Option.some("the minutes or seconds are out of range");
  return Option.none();
};

const parseTemporal = (type: string, text: string): Result.Result<Moment, string> => {
  const groups = temporalPatterns[type]?.exec(text)?.groups;
  if (groups === undefined) return Result.fail(`${quote(text)} is not a valid ${type}`);
  const fields = fieldsOf(groups);
  return Option.match(fieldError(fields), {
    onSome: (reason) => Result.fail(`${quote(text)} is not a valid ${type}: ${reason}`),
    onNone: () =>
      Result.map(offsetOf(groups["tz"]), (offset) => ({
        seconds:
          daysFromCivil(fields.y, fields.m, fields.d) * 86400 +
          fields.h * 3600 +
          fields.mi * 60 +
          fields.s,
        offset,
      })),
  });
};

/** XSD's partial order on date / time values: a value without a timezone is ±14 hours wide. */
const compareMoments = (left: Moment, right: Moment): Option.Option<-1 | 0 | 1> => {
  const at = (moment: Moment) => moment.seconds - Option.getOrElse(moment.offset, () => 0) * 60;
  if (Option.isSome(left.offset) === Option.isSome(right.offset))
    return Option.some(sign(at(left) - at(right)));
  const fourteen = 14 * 3600;
  const [lo, hi] = Option.isSome(left.offset)
    ? [at(left) - (at(right) + fourteen), at(left) - (at(right) - fourteen)]
    : [at(left) - fourteen - at(right), at(left) + fourteen - at(right)];
  return hi < 0 ? Option.some(-1) : lo > 0 ? Option.some(1) : Option.none();
};

const temporal = (type: string): Pick<SimpleChecker, "check" | "compare"> => ({
  check: (text) => Result.map(parseTemporal(type, text), () => text),
  compare: (left, right) =>
    Predicate.isString(left) && Predicate.isString(right)
      ? Result.match(Result.all([parseTemporal(type, left), parseTemporal(type, right)]), {
          onFailure: incomparable,
          onSuccess: ([firstMoment, secondMoment]) => compareMoments(firstMoment, secondMoment),
        })
      : Option.none(),
});

const durationPattern =
  /^(?<neg>-)?P(?=\d|T\d)(?:(?<y>\d+)Y)?(?:(?<mo>\d+)M)?(?:(?<d>\d+)D)?(?:T(?=\d)(?:(?<h>\d+)H)?(?:(?<mi>\d+)M)?(?:(?<s>\d+(?:\.\d+)?)S)?)?$/;

/** A duration as months and seconds, which only order each other when they agree. */
const durationParts = (text: string): Option.Option<readonly [number, number]> =>
  Option.map(Option.fromNullishOr(durationPattern.exec(text)?.groups), (group) => {
    const callback = (key: string) => Number(group[key] ?? "0");
    const factor = group["neg"] === undefined ? 1 : -1;
    return [
      factor * (callback("y") * 12 + callback("mo")),
      factor * (callback("d") * 86400 + callback("h") * 3600 + callback("mi") * 60 + callback("s")),
    ] as const;
  });

const duration: Pick<SimpleChecker, "check" | "compare"> = {
  check: (text) =>
    Option.isSome(durationParts(text)) && !text.endsWith("T")
      ? Result.succeed(text)
      : Result.fail(`${quote(text)} is not a valid duration`),
  compare: (left, right) => {
    if (!Predicate.isString(left) || !Predicate.isString(right)) return Option.none();
    return Option.flatMap(
      Option.all([durationParts(left), durationParts(right)]),
      ([[am, as], [bm, bs]]) => {
        const months = sign(am - bm);
        const seconds = sign(as - bs);
        return months === seconds || seconds === 0
          ? Option.some(months)
          : months === 0
            ? Option.some(seconds)
            : Option.none();
      },
    );
  },
};

// -----------------------------------------------------------------------------
// Primitive and built-in derived types
// -----------------------------------------------------------------------------

const invalid = (text: string, type: string) =>
  Result.fail(`${quote(text)} is not a valid ${type}`);

const decimalPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

const parseDecimal = (text: string): Result.Result<SimpleValue, string> => {
  if (!decimalPattern.test(text)) return invalid(text, "decimal");
  // The common form (digits, maybe a sign and a point between digits) needs no rewriting.
  const plain =
    text.charCodeAt(0) !== 43 &&
    !text.startsWith(".") &&
    !text.startsWith("-.") &&
    !text.endsWith(".");
  const unsigned = plain ? text : text.replace(/^\+/, "");
  const leading = plain ? text : unsigned.replace(/^(-?)\./, "$10.");
  return Result.fromOption(
    BigDecimal.fromString(plain ? text : leading.replace(/\.$/, "")),
    () => `${quote(text)} is not a valid decimal`,
  );
};

const floatPattern = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|-?INF|NaN)$/;

const parseFloating =
  (single: boolean) =>
  (text: string): Result.Result<SimpleValue, string> => {
    if (!floatPattern.test(text)) return invalid(text, single ? "float" : "double");
    const currentInfinity =
      text === "INF" ? Infinity : text === "-INF" ? -Infinity : text === "NaN" ? NaN : Number(text);
    return Result.succeed(single ? Math.fround(currentInfinity) : currentInfinity);
  };

/** An integer type with optional bounds; `asNumber` for the types that fit a `number`. */
const integerType = (
  name: string,
  min: bigint | undefined,
  max: bigint | undefined,
  asNumber: boolean,
) => {
  const low = min === undefined ? -Infinity : Number(min);
  const high = max === undefined ? Infinity : Number(max);
  return (text: string): Result.Result<SimpleValue, string> => {
    if (!integerPattern.test(text)) return invalid(text, name);
    // Up to 15 digits a `number` holds the value exactly (`|| 0` makes `-0` the `0` `BigInt` gives).
    if (asNumber && text.length <= 15) {
      const total = Number(text) || 0;
      return total < low || total > high
        ? Result.fail(`${text} is out of range for ${name}`)
        : Result.succeed(total);
    }
    const count = BigInt(text.charCodeAt(0) === 43 ? text.slice(1) : text);
    if ((min !== undefined && count < min) || (max !== undefined && count > max))
      return Result.fail(`${text} is out of range for ${name}`);
    return Result.succeed(asNumber ? Number(count) : count);
  };
};

const integerPattern = /^[+-]?\d+$/;

const hexPattern = /^(?:[0-9a-fA-F]{2})*$/;

const parseHex = (text: string): Result.Result<SimpleValue, string> =>
  hexPattern.test(text)
    ? Result.succeed(Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16)))
    : invalid(text, "hexBinary");

const base64Pattern =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})?$/;

/** The unused bits before padding are zero: `==` follows one of `AQgw`, and `=` one of `AEIMQUYcgkosw048`. */
const base64Padding = /^(?:[^=]*[AQgw]==|[^=]*[AEIMQUYcgkosw048]=|[^=]*)$/;

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const parseBase64 = (text: string): Result.Result<SimpleValue, string> => {
  const compact = text.replace(/ /g, "");
  if (!base64Pattern.test(compact) || !base64Padding.test(compact))
    return invalid(text, "base64Binary");
  const sextets = Array.map(Array.fromIterable(compact.replace(/=+$/, "")), (character) =>
    base64Alphabet.indexOf(character),
  );
  const bytes = Array.flatMap(Array.chunksOf(sextets, 4), (group) => {
    const [first, second = 0, third = 0, delta = 0] = group;
    const combined = (first << 18) | (second << 12) | (third << 6) | delta;
    return Array.take(
      [(combined >> 16) & 255, (combined >> 8) & 255, combined & 255],
      group.length - 1,
    );
  });
  return Result.succeed(Uint8Array.from(bytes));
};

const parseBoolean = (text: string): Result.Result<SimpleValue, string> =>
  text === "true" || text === "1"
    ? Result.succeed(true)
    : text === "false" || text === "0"
      ? Result.succeed(false)
      : invalid(text, "boolean");

const parseQName = (text: string, context: ValueContext): Result.Result<SimpleValue, string> => {
  if (!isQName(text)) return invalid(text, "QName");
  const colon = text.indexOf(":");
  const prefix = colon < 0 ? "" : text.slice(0, colon);
  const namespace = context.resolve(prefix);
  if (namespace === undefined && prefix !== "")
    return Result.fail(`the prefix "${prefix}" of ${quote(text)} is not bound`);
  return Result.succeed(clark(namespace ?? "", text.slice(colon + 1)));
};

const matches = (grammar: Parser.Parser<string>) => (text: string) =>
  Result.isSuccess(Parser.parse(grammar, text));
/**
 * `test`, answered by `ascii` first when it can be: names are mostly ASCII,
 * and an ASCII name the expression matches is one the grammar accepts.
 */
const orAscii =
  (ascii: RegExp, test: (s: string) => boolean) =>
  (text: string): boolean =>
    ascii.test(text) || test(text);

const isXmlName = orAscii(/^[A-Za-z_:][\w.:-]*$/, matches(NameGrammar));
const isNmtoken = orAscii(/^[\w.:-]+$/, matches(Nmtoken));
const isNCName = orAscii(/^[A-Za-z_][\w.-]*$/, isValidNCName);
const isQName = orAscii(/^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?$/, isValidName);

const named =
  (type: string, test: (s: string) => boolean) =>
  (text: string): Result.Result<SimpleValue, string> =>
    test(text) ? Result.succeed(text) : invalid(text, type);

const languagePattern = /^[a-zA-Z]{1,8}(?:-[a-zA-Z0-9]{1,8})*$/;

const anyString = (text: string): Result.Result<SimpleValue, string> => Result.succeed(text);

/** A built-in type: its base (for derivation) and how it checks and compares values. */
interface Builtin {
  readonly base: string;
  readonly kind: Kind;
  readonly whiteSpace: WhiteSpace;
  readonly identity?: Identity;
  readonly check: SimpleChecker["check"];
  readonly compare: SimpleChecker["compare"];
  /** A list of `item` (a built-in name), at least one long. */
  readonly listOf?: string;
}

const stringLike = (
  base: string,
  whiteSpace: WhiteSpace,
  check: Builtin["check"] = anyString,
): Builtin => ({
  base,
  kind: "string",
  whiteSpace,
  check,
  compare: incomparable,
});

const integerLike = (
  base: string,
  name: string,
  min: bigint | undefined,
  max: bigint | undefined,
  asNumber = false,
): Builtin => ({
  base,
  kind: asNumber ? "number" : "integer",
  whiteSpace: "collapse",
  check: integerType(name, min, max, asNumber),
  compare: asNumber ? compareNumbers : compareBigints,
});

const temporalType = (name: string): Builtin => ({
  base: "anySimpleType",
  kind: "temporal",
  whiteSpace: "collapse",
  ...temporal(name),
});

const two = (bits: bigint) => 2n ** bits;

/** Every built-in simple type, by local name in the XSD namespace. */
interface Builtins {
  readonly [key: string]: Builtin;
}

const builtins: Builtins = {
  anySimpleType: stringLike("anyType", "preserve"),
  string: stringLike("anySimpleType", "preserve"),
  normalizedString: stringLike("string", "replace"),
  token: stringLike("normalizedString", "collapse"),
  language: stringLike(
    "token",
    "collapse",
    named("language", (text) => languagePattern.test(text)),
  ),
  Name: stringLike("token", "collapse", named("Name", isXmlName)),
  NCName: stringLike("Name", "collapse", named("NCName", isNCName)),
  ID: { ...stringLike("NCName", "collapse", named("ID", isNCName)), identity: "ID" },
  IDREF: { ...stringLike("NCName", "collapse", named("IDREF", isNCName)), identity: "IDREF" },
  ENTITY: stringLike("NCName", "collapse", named("ENTITY", isNCName)),
  NMTOKEN: stringLike("token", "collapse", named("NMTOKEN", isNmtoken)),
  anyURI: stringLike("anySimpleType", "collapse"),
  NMTOKENS: { ...stringLike("anySimpleType", "collapse"), kind: "list", listOf: "NMTOKEN" },
  IDREFS: { ...stringLike("anySimpleType", "collapse"), kind: "list", listOf: "IDREF" },
  ENTITIES: { ...stringLike("anySimpleType", "collapse"), kind: "list", listOf: "ENTITY" },
  QName: { ...stringLike("anySimpleType", "collapse", parseQName), kind: "qname" },
  NOTATION: { ...stringLike("anySimpleType", "collapse", parseQName), kind: "qname" },
  boolean: { ...stringLike("anySimpleType", "collapse", parseBoolean), kind: "boolean" },
  base64Binary: { ...stringLike("anySimpleType", "collapse", parseBase64), kind: "binary" },
  hexBinary: { ...stringLike("anySimpleType", "collapse", parseHex), kind: "binary" },
  decimal: {
    base: "anySimpleType",
    kind: "decimal",
    whiteSpace: "collapse",
    check: parseDecimal,
    compare: compareDecimals,
  },
  float: {
    base: "anySimpleType",
    kind: "number",
    whiteSpace: "collapse",
    check: parseFloating(true),
    compare: compareNumbers,
  },
  double: {
    base: "anySimpleType",
    kind: "number",
    whiteSpace: "collapse",
    check: parseFloating(false),
    compare: compareNumbers,
  },
  duration: { base: "anySimpleType", kind: "duration", whiteSpace: "collapse", ...duration },
  dateTime: temporalType("dateTime"),
  time: temporalType("time"),
  date: temporalType("date"),
  gYearMonth: temporalType("gYearMonth"),
  gYear: temporalType("gYear"),
  gMonthDay: temporalType("gMonthDay"),
  gDay: temporalType("gDay"),
  gMonth: temporalType("gMonth"),
  integer: integerLike("decimal", "integer", undefined, undefined),
  nonPositiveInteger: integerLike("integer", "nonPositiveInteger", undefined, 0n),
  negativeInteger: integerLike("nonPositiveInteger", "negativeInteger", undefined, -1n),
  long: integerLike("integer", "long", -two(63n), two(63n) - 1n),
  int: integerLike("long", "int", -two(31n), two(31n) - 1n, true),
  short: integerLike("int", "short", -two(15n), two(15n) - 1n, true),
  byte: integerLike("short", "byte", -two(7n), two(7n) - 1n, true),
  nonNegativeInteger: integerLike("integer", "nonNegativeInteger", 0n, undefined),
  unsignedLong: integerLike("nonNegativeInteger", "unsignedLong", 0n, two(64n) - 1n),
  unsignedInt: integerLike("unsignedLong", "unsignedInt", 0n, two(32n) - 1n, true),
  unsignedShort: integerLike("unsignedInt", "unsignedShort", 0n, two(16n) - 1n, true),
  unsignedByte: integerLike("unsignedShort", "unsignedByte", 0n, two(8n) - 1n, true),
  positiveInteger: integerLike("nonNegativeInteger", "positiveInteger", 1n, undefined),
};

/** The built-in type a key names, if it names one. */
const builtinOf = (key: string): Option.Option<readonly [string, Builtin]> => {
  const prefix = builtin("");
  if (!key.startsWith(prefix)) return Option.none();
  const local = key.slice(prefix.length);
  return Option.map(
    Record.get<string, Builtin>(builtins, local),
    (other) => [local, other] as const,
  );
};

/** Is `key` a built-in simple type? */
export const isBuiltinSimple = (key: string): boolean => Option.isSome(builtinOf(key));

/** The key of the type a built-in type derives from. */
export const builtinBase = (key: string): Option.Option<string> =>
  Option.map(builtinOf(key), ([, other]) => builtin(other.base));

// -----------------------------------------------------------------------------
// Lists, unions and restrictions
// -----------------------------------------------------------------------------

const noItems = (): Result.Result<Array<SimpleValue>, string> => Result.succeed([]);

const noMember = (text: string): Result.Result<SimpleValue, string> =>
  Result.fail(`${quote(text)} is not valid for any member of the union`);

/** A list of `item`: whitespace-separated items, each checked on its own. */
export const listOf = (item: SimpleChecker): SimpleChecker => ({
  kind: "list",
  primitive: "list",
  whiteSpace: "collapse",
  identity: item.identity === "IDREF" ? "IDREFS" : "none",
  item,
  check: (text, context) =>
    Array.reduce(text === "" ? [] : text.split(" "), noItems(), (acc, token) =>
      Result.flatMap(acc, (items) =>
        Result.map(decode(item, token, context), (value) => {
          items.push(value);
          return items;
        }),
      ),
    ),
  compare: incomparable,
});

/** A union of `members`: the first member type a value is valid for decides it. */
export const unionOf = (members: ReadonlyArray<SimpleChecker>): SimpleChecker => ({
  kind: "union",
  primitive: "union",
  whiteSpace: "preserve",
  identity: "none",
  members,
  check: (text, context) =>
    Array.reduce(members, noMember(text), (acc, member) =>
      Result.isSuccess(acc) ? acc : decode(member, text, context),
    ),
  compare: incomparable,
});

/** How long a value is, for the length facets: characters, bytes or items. */
const lengthOf = (kind: Kind, normalized: string, value: SimpleValue): Option.Option<number> => {
  if (kind === "qname") return Option.none();
  if (value instanceof Uint8Array || Array.isArray(value)) return Option.some(value.length);
  return Option.some(Array.fromIterable(normalized).length);
};

/** The total and fraction digits of a decimal lexical form. */
const digitsOf = (normalized: string): readonly [number, number] => {
  const unsigned = normalized.replace(/^[+-]/, "");
  const [whole = "", fraction = ""] = unsigned.split(".");
  const integral = whole.replace(/^0+/, "");
  const fractional = fraction.replace(/0+$/, "");
  return [Math.max(1, integral.length + fractional.length), fractional.length];
};

type FacetTest = (normalized: string, value: SimpleValue) => Option.Option<string>;

const failsWhen = (failed: boolean, reason: () => string): Option.Option<string> =>
  failed ? Option.some(reason()) : Option.none();

// Each facet's test, for the facets a restriction gives: a value is only tested by those.

const lengthTests = (base: SimpleChecker, facets: Facets): ReadonlyArray<FacetTest> => {
  const bound = (
    limit: number | undefined,
    ok: (n: number, l: number) => boolean,
    what: string,
  ): ReadonlyArray<FacetTest> =>
    limit === undefined
      ? []
      : [
          (normalized, value) =>
            Option.flatMap(lengthOf(base.kind, normalized, value), (count) =>
              failsWhen(!ok(count, limit), () => `the length ${count} is not ${what} ${limit}`),
            ),
        ];
  return [
    ...bound(facets.length, (count, length) => count === length, "exactly"),
    ...bound(facets.minLength, (count, length) => count >= length, "at least"),
    ...bound(facets.maxLength, (count, length) => count <= length, "at most"),
  ];
};

const digitTests = (facets: Facets): ReadonlyArray<FacetTest> => {
  const { totalDigits, fractionDigits } = facets;
  return [
    ...(totalDigits === undefined
      ? []
      : [
          (normalized: string) =>
            failsWhen(
              digitsOf(normalized)[0] > totalDigits,
              () => `${normalized} has more than ${totalDigits} digits`,
            ),
        ]),
    ...(fractionDigits === undefined
      ? []
      : [
          (normalized: string) =>
            failsWhen(
              digitsOf(normalized)[1] > fractionDigits,
              () => `${normalized} has more than ${fractionDigits} fraction digits`,
            ),
        ]),
  ];
};

const rangeBounds = [
  ["minInclusive", (offset: number) => offset >= 0, "at least"],
  ["maxInclusive", (offset: number) => offset <= 0, "at most"],
  ["minExclusive", (offset: number) => offset > 0, "greater than"],
  ["maxExclusive", (offset: number) => offset < 0, "less than"],
] as const;

const rangeTests = (
  base: SimpleChecker,
  facets: Facets,
): Result.Result<ReadonlyArray<FacetTest>, string> =>
  Result.all(
    Array.flatMap(rangeBounds, ([facet, ok, what]) => {
      const lexical = facets[facet];
      if (lexical === undefined) return [];
      const test = Result.map(
        Result.mapError(
          decode(base, lexical, noContext),
          (reason) => `the ${facet} facet is invalid: ${reason}`,
        ),
        (limit): FacetTest =>
          (normalized, value) =>
            failsWhen(
              !Option.exists(base.compare(value, limit), ok),
              () => `${quote(normalized)} is not ${what} ${lexical}`,
            ),
      );
      return [test];
    }),
  );

const patternTest = (
  patterns: ReadonlyArray<string> | undefined,
): Result.Result<ReadonlyArray<FacetTest>, string> => {
  if (patterns === undefined || Array.isReadonlyArrayEmpty(patterns)) return Result.succeed([]);
  return Result.map(
    Result.all(Array.map(patterns, compilePattern)),
    (matchers): ReadonlyArray<FacetTest> => [
      (normalized) =>
        failsWhen(
          !matchers.some((accepts) => accepts(normalized)),
          () => `${quote(normalized)} does not match the pattern ${patterns.join(" | ")}`,
        ),
    ],
  );
};

const enumerationTest = (
  base: SimpleChecker,
  enumeration: ReadonlyArray<string> | undefined,
): Result.Result<ReadonlyArray<FacetTest>, string> => {
  if (enumeration === undefined) return Result.succeed([]);
  // QName values are enumerated in Clark notation, which is what they decode to.
  const decoded = Result.all(
    Array.map(enumeration, (lexical) =>
      base.kind === "qname"
        ? Result.succeed<SimpleValue>(lexical)
        : decode(base, lexical, noContext),
    ),
  );
  return Result.map(
    Result.mapError(decoded, (reason) => `an enumerated value is invalid: ${reason}`),
    (values): ReadonlyArray<FacetTest> => [
      (normalized, value) =>
        failsWhen(
          !values.some((simpleValue) => equalValues(simpleValue, value)),
          () => `${quote(normalized)} is not one of ${enumeration.map(quote).join(", ")}`,
        ),
    ],
  );
};

/** `base`, restricted by one derivation step's facets. */
export const restrict = (
  base: SimpleChecker,
  facets: Facets,
): Result.Result<SimpleChecker, string> =>
  Result.map(
    Result.all([
      rangeTests(base, facets),
      patternTest(facets.patterns),
      enumerationTest(base, facets.enumeration),
    ]),
    ([ranges, pattern, enumeration]): SimpleChecker => {
      const tests = [
        ...lengthTests(base, facets),
        ...digitTests(facets),
        ...ranges,
        ...pattern,
        ...enumeration,
      ];
      return {
        ...base,
        whiteSpace: facets.whiteSpace ?? base.whiteSpace,
        ...maybe("enumeration", facets.enumeration ?? base.enumeration),
        check: (normalized, context) => {
          const checked = base.check(normalized, context);
          return Result.isFailure(checked)
            ? checked
            : firstFailure(tests, normalized, checked.success, checked);
        },
      };
    },
  );

/** `checked` (of `value`), unless one of `tests` fails the value: the first one's reason then. */
const firstFailure = (
  tests: ReadonlyArray<FacetTest>,
  normalized: string,
  value: SimpleValue,
  checked: Result.Result<SimpleValue, string>,
): Result.Result<SimpleValue, string> =>
  Array.reduce(tests, checked, (acc, test) => {
    if (Result.isFailure(acc)) return acc;
    const failed = test(normalized, value);
    return Option.isSome(failed) ? Result.fail(failed.value) : acc;
  });

/** The checker for a built-in type, if `key` names one. */
export const builtinChecker = (key: string): Option.Option<SimpleChecker> =>
  Option.map(builtinOf(key), ([local, other]) => {
    const atomic: SimpleChecker = {
      kind: other.kind,
      whiteSpace: other.whiteSpace,
      identity: other.identity ?? "none",
      primitive: primitiveOf(local),
      check: other.check,
      compare: other.compare,
    };
    if (other.listOf === undefined) return atomic;
    const item = builtinOfLocal(other.listOf);
    const list = listOf(item);
    return {
      ...list,
      check: (text, context) =>
        Result.flatMap(list.check(text, context), (items) =>
          Array.isArray(items) && Array.isReadonlyArrayEmpty(items)
            ? Result.fail(`a ${other.listOf}S value needs at least one item`)
            : Result.succeed(items),
        ),
    };
  });

/** The (atomic) checker of a built-in type named by local name. */
const builtinOfLocal = (local: string): SimpleChecker => {
  const other = builtins[local] ?? builtins["string"];
  return {
    kind: other?.kind ?? "string",
    whiteSpace: other?.whiteSpace ?? "preserve",
    identity: other?.identity ?? "none",
    primitive: primitiveOf(builtins[local] === undefined ? "string" : local),
    check: other?.check ?? anyString,
    compare: other?.compare ?? incomparable,
  };
};

/**
 * The primitive type a built-in type derives from, by local name: the last
 * type before `anySimpleType` on its chain of bases.
 */
const primitiveOf = (local: string): string => {
  const base = builtins[local]?.base;
  return base === undefined || base === "anySimpleType" || base === "anyType"
    ? local
    : primitiveOf(base);
};

const hex = (bytes: Uint8Array): string =>
  Array.map(Array.fromIterable(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** The canonical form of an atomic value, the same for every lexical form of it. */
const canonical = (value: SimpleValue): string => {
  if (BigDecimal.isBigDecimal(value)) return BigDecimal.format(BigDecimal.normalize(value));
  if (value instanceof Uint8Array) return hex(value);
  return String(value);
};

/**
 * The identity of a raw value as `checker` decodes it, for comparing
 * identity-constraint fields (XSD 1.0 §3.11.4): equal exactly when the values
 * are equal in their value space. Values of different primitive types differ
 * however they are written (`decimal` covers every integer type, so `1.0`, `1`
 * and an `xs:int` `01` are one value); a list is its items' identities; a
 * union value takes the identity of the first member type that accepts it.
 * Dates, times and durations are compared by their normalized lexical form.
 */
export const identityKey = (
  checker: SimpleChecker,
  raw: string,
  context: ValueContext,
): Result.Result<string, string> => {
  if (checker.kind === "union") {
    const none: Result.Result<string, string> = Result.fail(
      `${quote(raw)} is not valid for any member of the union`,
    );
    return Array.reduce(checker.members ?? [], none, (acc, member) =>
      Result.isSuccess(acc) ? acc : identityKey(member, raw, context),
    );
  }
  return Result.flatMap(decode(checker, raw, context), (value) => {
    const item = checker.item;
    if (checker.kind === "list" && item !== undefined && Array.isArray(value)) {
      const tokens = normalize(raw, "collapse");
      return Result.map(
        Result.all(
          Array.map(tokens === "" ? [] : tokens.split(" "), (text) =>
            identityKey(item, text, context),
          ),
        ),
        (items) => `list(${items.join("\u0001")})`,
      );
    }
    return Result.succeed(`${checker.primitive}:${canonical(value)}`);
  });
};
