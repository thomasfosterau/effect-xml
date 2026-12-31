/**
 * `fn:format-dateTime`, `fn:format-date` and `fn:format-time` (F&O 3.1
 * §9.8): picture strings of literal text and `[…]` variable markers, each a
 * component, presentation modifiers and a width.
 *
 * The language is English and the calendars are `AD` (the default, also
 * accepted as `CE`) and `ISO`; weeks are ISO weeks (Monday first, week one
 * holding the year's first Thursday) in both. Any other valid language or
 * calendar falls back to these, and the result says so with a
 * `[Language: en]` or `[Calendar: AD]` prefix, as §9.8.4.8 asks. A
 * `$place` that is an IANA timezone name (`America/New_York`) moves the
 * value to that zone's offset at that instant, and names it for `[ZN]`,
 * through `Intl.DateTimeFormat`; any other place is ignored, and `[ZN]`
 * then names the North American zones (and `GMT`, `IST`) by offset alone.
 */
import * as Array from "effect/Array";
import * as BigDecimal from "effect/BigDecimal";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type { Sequence } from "../../item.ts";
import { raise } from "../raise.ts";
import {
  civilFromDays,
  daysFromCivil,
  partsAt,
  partsOf,
  timelineSeconds,
  type DateTimeParts,
} from "../temporal.ts";
import type { BuiltinSpec, Call } from "./define.ts";
import {
  decimal,
  digitPattern,
  formatInSequence,
  isDigitSign,
  patternOf,
  sequenceOf,
  toFamily,
  type DigitPattern,
} from "./numbering.ts";
import { arg, clarkOfEQName, optionalAtom, str, text } from "./values.ts";

const pictureError = (what: string, offset: number): never =>
  raise("FOFD1340", `invalid date/time picture: ${what}`, offset);

/** A variable marker, parsed. */
interface Marker {
  readonly component: string;
  readonly first: string | undefined;
  readonly second: string | undefined;
  /** The width modifier's bounds; `undefined` for `*` or no width modifier. */
  readonly min: number | undefined;
  readonly max: number | undefined;
  readonly hasWidth: boolean;
}

const COMPONENTS = "YMDdFWwHhPmsfZzCE";
const DATE_ONLY = "YMDdFWwE";
const TIME_ONLY = "HhPmsf";

/** A width bound: `undefined` for `*`. */
const bound = (state: string | undefined): number | undefined =>
  state === undefined || state === "*" ? undefined : Number(state);

const widthOf = (
  width: string,
  offset: number,
): readonly [number | undefined, number | undefined] => {
  const match = /^(\*|\d+)(?:-(\*|\d+))?$/.exec(width);
  if (match === null) return pictureError(`the width modifier ",${width}"`, offset);
  const min = bound(match[1]);
  const max = bound(match[2]);
  if ((min !== undefined && min < 1) || (max !== undefined && (max < 1 || max < (min ?? 1))))
    return pictureError(`the width modifier ",${width}"`, offset);
  return [min, max];
};

const markerOf = (raw: string, offset: number): Marker => {
  const body = raw.replace(/[ \t\r\n]/g, "");
  const [component = "", ...rest] = Array.fromIterable(body);
  if (!COMPONENTS.includes(component) || component === "")
    return pictureError(`the variable marker [${raw}]`, offset);
  const modifiers = rest.join("");
  const comma = modifiers.lastIndexOf(",");
  const presentation = comma < 0 ? modifiers : modifiers.slice(0, comma);
  const [min, max] =
    comma < 0 ? [undefined, undefined] : widthOf(modifiers.slice(comma + 1), offset);
  const cs = Array.fromIterable(presentation);
  const last = cs[cs.length - 1];
  const split = cs[1] !== undefined && last !== undefined && "atco".includes(last);
  const first = split ? cs.slice(0, -1).join("") : presentation;
  const marker: Marker = {
    component,
    first: first === "" ? undefined : first,
    second: split ? last : undefined,
    min,
    max,
    hasWidth: comma >= 0,
  };
  if (marker.first !== undefined && /\p{Nd}/u.test(marker.first)) {
    const checked =
      component === "f" ? Array.fromIterable(marker.first).toReversed().join("") : marker.first;
    if (digitPattern(checked) === undefined)
      return pictureError(`the presentation modifier "${marker.first}"`, offset);
  }
  return marker;
};

/** A picture string's literal text and variable markers. */
const parsePicture = (picture: string, offset: number): ReadonlyArray<string | Marker> =>
  (picture.match(/\[\[|\]\]|\[[^\]]*\]|\[|\]|[^[\]]+/g) ?? []).map((token) => {
    if (token === "[[" || token === "]]") return token.slice(1);
    if (token === "[") return pictureError("an unclosed variable marker", offset);
    if (token === "]") return pictureError("an unmatched ]", offset);
    return token.startsWith("[") ? markerOf(token.slice(1, -1), offset) : token;
  });

// -----------------------------------------------------------------------------
// Calendar arithmetic
// -----------------------------------------------------------------------------

/** The day of the week, Monday 1 to Sunday 7. */
const weekday = (days: bigint): number => Number((((days + 3n) % 7n) + 7n) % 7n) + 1;

/** The Thursday of a day's ISO week, as a day count. */
const thursdayOf = (days: bigint): bigint => days - BigInt(weekday(days)) + 4n;

/** The ISO week of the year a day is in. */
const isoWeek = (days: bigint): number => {
  const thursday = thursdayOf(days);
  const [year] = civilFromDays(thursday);
  return Number((thursday - daysFromCivil(year, 1, 1)) / 7n) + 1;
};

/** The Monday of the week that holds a month's first Thursday. */
const weekOne = (yValue: bigint, size: number): bigint => {
  const first = daysFromCivil(yValue, size, 1);
  return thursdayOf(first + BigInt((4 - weekday(first) + 7) % 7)) - 3n;
};

/**
 * The week of the month a day is in: week one is the week (Monday to
 * Sunday) holding the month's first Thursday, and days before it are in the
 * previous month's last week.
 */
const weekOfMonth = (days: bigint): number => {
  const [year, month] = civilFromDays(days);
  const start = weekOne(year, month);
  const from =
    days >= start ? start : month === 1 ? weekOne(year - 1n, 12) : weekOne(year, month - 1);
  return Number((days - from) / 7n) + 1;
};

// -----------------------------------------------------------------------------
// Names
// -----------------------------------------------------------------------------

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** Conventional abbreviations longer than three letters. */
const ABBREVIATIONS = /*#__PURE__*/ HashMap.make(
  ["Tuesday", ["Tues"]],
  ["Wednesday", ["Weds"]],
  ["Thursday", ["Thurs", "Thur"]],
  ["September", ["Sept"]],
);

/** A name fitted to a width: abbreviated to at most `max` characters, padded with spaces to `min`. */
const fitName = (name: string, min: number | undefined, max: number | undefined): string => {
  const fitted =
    max === undefined || name.length <= max
      ? name
      : ([...Option.getOrElse(HashMap.get(ABBREVIATIONS, name), () => []), name.slice(0, 3)].find(
          (left) => left.length <= max,
        ) ?? name.slice(0, max));
  return fitted.padEnd(min ?? 0, " ");
};

const cased = (name: string, token: string): string =>
  token === "N" ? name.toUpperCase() : token === "n" ? name.toLowerCase() : name;

const isNameToken = (token: string | undefined): token is string =>
  token === "N" || token === "n" || token === "Nn";

// -----------------------------------------------------------------------------
// Components
// -----------------------------------------------------------------------------

/** What formatting a value needs: its parts, its day count and the calendar. */
interface Value {
  readonly parts: DateTimeParts;
  readonly days: bigint;
  readonly iso: boolean;
  /** Whether the value has a date (an `xs:time` does not). */
  readonly hasDate: boolean;
  /** The timezone's name, when the `$place` argument named an IANA timezone. */
  readonly zoneName: string | undefined;
}

/** The components' default presentation modifiers, other than `1`. */
const DEFAULTS = /*#__PURE__*/ HashMap.make(
  ["m", "01"],
  ["s", "01"],
  ["F", "n"],
  ["P", "n"],
  ["C", "n"],
  ["E", "n"],
  ["Z", "01:01"],
  ["z", "01:01"],
);

const defaultOf = (component: string): string =>
  Option.getOrElse(HashMap.get(DEFAULTS, component), () => "1");

/** The components that have names, and their names. */
const NAMES = /*#__PURE__*/ HashMap.fromIterable<string, (v: Value) => string | undefined>([
  ["M", (value) => MONTHS[value.parts.month - 1]],
  ["F", (value) => DAYS[weekday(value.days) - 1]],
  ["P", (value) => (value.parts.hour < 12 ? "Am" : "Pm")],
  ["C", (value) => (value.iso ? "ISO" : "AD")],
  [
    "E",
    (value) =>
      value.iso ? (value.parts.year < 0n ? "-" : "") : value.parts.year > 0n ? "AD" : "BC",
  ],
]);

/** A component's name, for the components that have one. */
const nameOf = (component: string, value: Value): string | undefined =>
  Option.match(HashMap.get(NAMES, component), {
    onNone: () => undefined,
    onSome: (transform) => transform(value),
  });

/** A decimal's integer part. */
const wholeOf = (bigDecimal: BigDecimal.BigDecimal): bigint => {
  const whole = BigDecimal.normalize(BigDecimal.floor(bigDecimal));
  return whole.scale >= 0
    ? whole.value / 10n ** BigInt(whole.scale)
    : whole.value * 10n ** BigInt(-whole.scale);
};

/** The integer-valued components and their values. */
const NUMBERS = /*#__PURE__*/ HashMap.fromIterable<string, (v: Value) => bigint>([
  [
    "Y",
    ({ parts: { year }, iso }) => (iso ? (year < 0n ? -year : year) : year > 0n ? year : 1n - year),
  ],
  ["M", (value) => BigInt(value.parts.month)],
  ["D", (value) => BigInt(value.parts.day)],
  ["d", (value) => value.days - daysFromCivil(value.parts.year, 1, 1) + 1n],
  ["F", (value) => BigInt(weekday(value.days))],
  ["W", (value) => BigInt(isoWeek(value.days))],
  ["w", (value) => BigInt(weekOfMonth(value.days))],
  ["H", (value) => BigInt(value.parts.hour)],
  ["h", (value) => BigInt(value.parts.hour % 12 === 0 ? 12 : value.parts.hour % 12)],
  ["m", (value) => BigInt(value.parts.minute)],
  ["s", (value) => wholeOf(value.parts.second)],
]);

/** A component's numeric value. */
const numberOf = (component: string, value: Value): bigint =>
  Option.match(HashMap.get(NUMBERS, component), {
    onNone: () => 0n,
    onSome: (transform) => transform(value),
  });

/** A digit pattern widened to `min` mandatory digits (§9.8.4.4): optional digits first, then new ones. */
const widened = (pattern: DigitPattern, min: number | undefined): DigitPattern => {
  if (min === undefined || pattern.grouping.kind !== "none" || pattern.mandatory >= min)
    return pattern;
  return {
    ...pattern,
    mandatory: min,
    optional: Math.max(0, pattern.optional - (min - pattern.mandatory)),
  };
};

/** An integer-valued component (§9.8.4.4, and the year's rules of §9.8.4.5). */
const formatInteger = (marker: Marker, value: Value): string => {
  const component = marker.component;
  const token = marker.first ?? defaultOf(component);
  const chosen = sequenceOf(token);
  // A token this implementation does not support means the component's default.
  const sequence =
    chosen === undefined || (chosen === decimal && token !== "1")
      ? (sequenceOf(defaultOf(component)) ?? decimal)
      : chosen;
  const ordinal = marker.second === "o";
  const pattern = patternOf(sequence);
  const digits = pattern === undefined ? 0 : pattern.mandatory + pattern.optional;
  const width = component === "Y" ? (marker.max ?? (digits >= 2 ? digits : undefined)) : undefined;
  const remainder =
    width === undefined
      ? numberOf(component, value)
      : numberOf(component, value) % 10n ** BigInt(width);
  if (pattern !== undefined)
    return formatInSequence(
      remainder,
      { _tag: "Digits", pattern: widened(pattern, marker.min) },
      ordinal,
    );
  return formatInSequence(remainder, sequence, ordinal).padEnd(marker.min ?? 0, " ");
};

/** The fractional seconds (§9.8.4.6): digits from the left, truncated, never rounded. */
const formatFraction = (marker: Marker, value: Value): string => {
  const bigDecimal = BigDecimal.normalize(value.parts.second);
  const all =
    bigDecimal.scale > 0 ? bigDecimal.value.toString().padStart(bigDecimal.scale + 1, "0") : "";
  const digits = bigDecimal.scale > 0 ? all.slice(all.length - bigDecimal.scale) : "";
  const token = marker.first ?? "1";
  const cs = Array.fromIterable(token);
  const zero =
    cs.map((character) => digitPattern(character)?.zero).find((zValue) => zValue !== undefined) ??
    0x30;
  const mandatory = cs.filter((character) => /\p{Nd}/u.test(character)).length || 1;
  const optional = cs.filter((character) => character === "#").length;
  // Each separator's position: the digits to its left.
  const separators = cs.flatMap((character, index) =>
    isDigitSign(character)
      ? []
      : [[cs.slice(0, index).filter(isDigitSign).length, character] as const],
  );
  const single = mandatory === 1 && optional === 0 && Array.isReadonlyArrayEmpty(separators);
  const least = Math.max(mandatory, marker.min ?? 0);
  const most =
    marker.max !== undefined
      ? Math.max(mandatory + optional, least, marker.max)
      : single && (!marker.hasWidth || marker.max === undefined)
        ? Number.POSITIVE_INFINITY
        : Math.max(mandatory + optional, least);
  const kept = digits.padEnd(least, "0").slice(0, most);
  const trimmed =
    kept.length > least ? kept.slice(0, least) + kept.slice(least).replace(/0+$/, "") : kept;
  return globalThis.Array.from(toFamily(trimmed, zero))
    .map((data, index) => (separators.find(([at]) => at === index && index > 0)?.[1] ?? "") + data)
    .join("");
};

const MILITARY = "ZABCDEFGHIKLM";
const MILITARY_WEST = "NOPQRSTUVWXY";

/** A timezone offset as a digit pattern asks: hours, then minutes when the pattern or the offset needs them. */
const numericZone = (tz: number, token: string, zuluForZero: boolean): string => {
  if (zuluForZero && tz === 0) return "Z";
  const cs = Array.fromIterable(token);
  const zero =
    cs.map((character) => digitPattern(character)?.zero).find((zValue) => zValue !== undefined) ??
    0x30;
  const sep = cs.find((character) => !isDigitSign(character));
  const sign = tz < 0 ? "-" : "+";
  const abs = Math.abs(tz);
  const hours = Math.floor(abs / 60);
  const minutes = String(abs % 60).padStart(2, "0");
  const mandatory = cs.filter((character) => /\p{Nd}/u.test(character));
  const digits = cs.filter(isDigitSign).length;
  const family = (state: string) => toFamily(state, zero);
  if (sep !== undefined) {
    const before = cs
      .slice(0, cs.indexOf(sep))
      .filter((character) => /\p{Nd}/u.test(character)).length;
    return `${sign}${family(String(hours).padStart(before, "0"))}${sep}${family(minutes)}`;
  }
  if (digits <= 2) {
    const familyText = family(String(hours).padStart(mandatory.length, "0"));
    return abs % 60 === 0 ? `${sign}${familyText}` : `${sign}${familyText}:${family(minutes)}`;
  }
  return `${sign}${family(String(hours).padStart(Math.max(1, mandatory.length - 2), "0"))}${family(minutes)}`;
};

/** North American timezone names (the default §9.8.4.7 suggests), by offset in minutes: standard time. */
const STANDARD_ZONES = /*#__PURE__*/ HashMap.make(
  [-600, "HST"],
  [-540, "AKST"],
  [-480, "PST"],
  [-420, "MST"],
  [-360, "CST"],
  [-300, "EST"],
  [-240, "AST"],
  [0, "GMT"],
  [330, "IST"],
);

/** The same, in daylight saving time. */
const DAYLIGHT_ZONES = /*#__PURE__*/ HashMap.make(
  [-600, "HST"],
  [-480, "AKDT"],
  [-420, "PDT"],
  [-360, "MDT"],
  [-300, "CDT"],
  [-240, "EDT"],
  [0, "GMT"],
  [330, "IST"],
);

/** Whether a date is in United States daylight saving time: the second Sunday in March to the first in November. */
const isDaylight = (value: Value): boolean => {
  const sunday = (month: number, nth: number): bigint => {
    const first = daysFromCivil(value.parts.year, month, 1);
    return first + BigInt((7 - weekday(first)) % 7) + BigInt(7 * (nth - 1));
  };
  return value.hasDate && value.days >= sunday(3, 2) && value.days < sunday(11, 1);
};

/** A timezone's name for `[ZN]`: the `$place` zone's, or the North American one for its offset. */
const zoneNameOf = (tz: number, value: Value): string | undefined =>
  value.zoneName ??
  Option.getOrUndefined(HashMap.get(isDaylight(value) ? DAYLIGHT_ZONES : STANDARD_ZONES, tz));

/** A whole-hour offset of at most twelve hours as a military timezone letter. */
const militaryOf = (tz: number): string | undefined => {
  if (tz % 60 !== 0 || Math.abs(tz) > 720) return undefined;
  return tz >= 0 ? MILITARY[tz / 60] : MILITARY_WEST[-tz / 60 - 1];
};

/** The timezone components (§9.8.4.7). */
const formatZone = (marker: Marker, value: Value): string => {
  const tz = value.parts.tz;
  const token = marker.first ?? "01:01";
  if (tz === undefined) return token === "Z" ? "J" : "";
  const named = isNameToken(token) ? zoneNameOf(tz, value) : undefined;
  if (named !== undefined) return named.padEnd(marker.min ?? 0, " ");
  const zone =
    (token === "Z" ? militaryOf(tz) : undefined) ??
    numericZone(tz, /\p{Nd}/u.test(token) ? token : "01:01", marker.second === "t");
  const prefixed = marker.component === "z" ? `GMT${zone}` : zone;
  return prefixed.padEnd(marker.min ?? 0, " ");
};

const formatMarker = (marker: Marker, value: Value): string => {
  const component = marker.component;
  if (component === "f") return formatFraction(marker, value);
  if (component === "Z" || component === "z") return formatZone(marker, value);
  const token = marker.first ?? defaultOf(component);
  const name = nameOf(component, value);
  if (
    name !== undefined &&
    (isNameToken(token) || component === "P" || component === "C" || component === "E")
  )
    return fitName(cased(name, isNameToken(token) ? token : "n"), marker.min, marker.max);
  return formatInteger(marker, value);
};

// -----------------------------------------------------------------------------
// The functions
// -----------------------------------------------------------------------------

/** The calendar designators of §9.8.4.8. */
const CALENDARS =
  "AD AH AME AM AP AS BE CB CE CL CS EE FE ISO JE KE KY ME MS NS OS RS SE SH SS TE VE VS".split(
    " ",
  );

/** The calendar the argument names: `ISO`, `AD`, or (for any other valid one) `AD` with a fallback prefix. */
const calendarOf = (calendar: Sequence, call: Call): readonly [iso: boolean, prefix: string] => {
  if (Array.isReadonlyArrayEmpty(calendar)) return [false, ""];
  const name = text(calendar);
  const clark = clarkOfEQName(name, call);
  if (clark === undefined) return pictureError(`the calendar "${name}"`, call.offset);
  if (!clark.startsWith("{}")) return [false, "[Calendar: AD]"];
  const local = clark.slice(2);
  if (!CALENDARS.includes(local)) return pictureError(`the calendar "${name}"`, call.offset);
  return local === "ISO"
    ? [true, ""]
    : local === "AD" || local === "CE"
      ? [false, ""]
      : [false, "[Calendar: AD]"];
};

/** A part of an instant's timezone as `Intl` writes it in a locale; `None` for an unknown zone. */
const zonePart = (
  zone: string,
  locale: string,
  option: "short" | "longOffset",
  millis: number,
): Option.Option<string> =>
  Option.liftThrowable(() =>
    new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: option })
      .formatToParts(millis)
      .find((part) => part.type === "timeZoneName"),
  )().pipe(
    Option.flatMap(Option.fromUndefinedOr),
    Option.map((part) => part.value),
  );

/**
 * The value moved to the IANA timezone `place` names (`America/New_York`),
 * with that zone's offset and abbreviation at that instant (through `Intl`);
 * `undefined` when the value has no timezone or the zone is not known.
 */
const inPlace = (
  dateTimeParts: DateTimeParts,
  place: string,
): readonly [DateTimeParts, string | undefined] | undefined => {
  if (dateTimeParts.tz === undefined || !place.includes("/")) return undefined;
  const seconds = timelineSeconds(dateTimeParts, 0);
  const millis = BigDecimal.toNumberUnsafe(seconds) * 1000;
  const offset = Option.flatMapNullishOr(zonePart(place, "en-US", "longOffset", millis), (output) =>
    /^GMT(?:([+-])(\d\d):(\d\d))?$/.exec(output),
  );
  if (Option.isNone(offset)) return undefined;
  const [, sign = "+", hours = "0", minutes = "0"] = offset.value;
  const tz = (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
  const name = ["en-US", "en-GB"]
    .flatMap((locale) => Option.toArray(zonePart(place, locale, "short", millis)))
    .find((node) => !/^(GMT|UTC)[+-]/.test(node) && node !== "");
  return [partsAt(seconds, tz), name];
};

/** The fallback prefix for a language other than English. */
const languagePrefix = (language: Sequence): string => {
  const lang = text(language);
  return lang === "" || /^en(-|$)/i.test(lang) ? "" : "[Language: en]";
};

const formatTemporal =
  (kind: "dateTime" | "date" | "time") =>
  (args: ReadonlyArray<Sequence>, call: Call): Sequence => {
    const value = optionalAtom(arg(args, 0));
    const parts = parsePicture(text(arg(args, 1)), call.offset);
    const unavailable = kind === "date" ? TIME_ONLY : kind === "time" ? DATE_ONLY : "";
    const missing = parts
      .filter((part): part is Marker => !Predicate.isString(part))
      .find((part) => unavailable.includes(part.component));
    if (missing !== undefined)
      return raise(
        "FOFD1350",
        `an xs:${kind} has no component [${missing.component}]`,
        call.offset,
      );
    if (value === undefined) return [];
    const [iso, calendarPrefix] = calendarOf(arg(args, 3), call);
    const prefix = calendarPrefix + languagePrefix(arg(args, 2));
    return Option.match(partsOf(value), {
      onNone: () => [],
      onSome: (given) => {
        const moved = inPlace(given, text(arg(args, 4)));
        const movedEntry = moved?.[0] ?? given;
        const innerValue: Value = {
          parts: movedEntry,
          days: daysFromCivil(movedEntry.year, movedEntry.month, movedEntry.day),
          iso,
          hasDate: kind !== "time",
          zoneName: moved?.[1],
        };
        return str(
          prefix +
            parts
              .map((part) => (Predicate.isString(part) ? part : formatMarker(part, innerValue)))
              .join(""),
        );
      },
    });
  };

const forms = (
  name: string,
  type: string,
  kind: "dateTime" | "date" | "time",
): ReadonlyArray<BuiltinSpec> => [
  { name, params: [`${type}?`, "xs:string"], result: "xs:string?", impl: formatTemporal(kind) },
  {
    name,
    params: [`${type}?`, "xs:string", "xs:string?", "xs:string?", "xs:string?"],
    result: "xs:string?",
    impl: formatTemporal(kind),
  },
];

/** The date and time formatting functions. */
export const dateFormatting: ReadonlyArray<BuiltinSpec> = [
  ...forms("fn:format-dateTime", "xs:dateTime", "dateTime"),
  ...forms("fn:format-date", "xs:date", "date"),
  ...forms("fn:format-time", "xs:time", "time"),
];
