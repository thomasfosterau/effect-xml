/**
 * Numbering sequences, as `fn:format-integer` and the date formatting
 * functions use them (F&O 3.1 §4.6.1): decimal digit patterns with grouping
 * separators in any Unicode digit family, alphabetic (`A`, `a`, Greek `Α`,
 * `α`), roman (`I`, `i`), English words (`W`, `w`, `Ww`), the circled and
 * parenthesized digit sequences, and English ordinals for each.
 *
 * Every other format token falls back to `1`, as the specification requires
 * of a sequence an implementation does not support; so do numbers outside a
 * sequence's range (zero for the alphabetic and roman sequences, four
 * thousand and more for roman numerals).
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";

const isNd = (cp: number): boolean => /^\p{Nd}$/u.test(String.fromCodePoint(cp));

/** The first code point of the run of mathematical digits, which come in five families of ten without gaps. */
const MATH_DIGITS = 0x1d7ce;

/**
 * The zero of the digit family `cp` is in, or `undefined` when `cp` is not a
 * decimal digit. Families are runs of ten consecutive `Nd` characters, so
 * the zero is the start of the run (the mathematical digits' five runs abut).
 */
const zeroOf = (cp: number): number | undefined => {
  if (!isNd(cp)) return undefined;
  if (cp >= MATH_DIGITS && cp <= MATH_DIGITS + 49) return cp - ((cp - MATH_DIGITS) % 10);
  // Walk back to the first digit of the run, at most nine places.
  const back = Array.makeBy(9, (index) => cp - index - 1).findIndex((code) => !isNd(code));
  return cp - (back < 0 ? 9 : back);
};

/** Whether a character is a digit sign: `#` or a decimal digit. */
export const isDigitSign = (character: string): boolean =>
  character === "#" || isNd(character.codePointAt(0) ?? 0);

/** Whether a character is a letter or number of any kind: not a grouping separator. */
const isAlphanumeric = (character: string): boolean => /^[\p{N}\p{L}]$/u.test(character);

/** Grouping separators: none, every `size` digits, or at fixed positions (digits to the right of each). */
export type Grouping =
  | { readonly kind: "none" }
  | { readonly kind: "regular"; readonly size: number; readonly separator: string }
  | { readonly kind: "fixed"; readonly at: ReadonlyArray<readonly [number, string]> };

/** A decimal digit pattern (`#,##0`, `001`, `٠٠`): its digit family, its digit counts and its grouping. */
export interface DigitPattern {
  readonly zero: number;
  readonly mandatory: number;
  readonly optional: number;
  readonly grouping: Grouping;
}

/** The grouping a pattern's separators describe: `at` is (position, separator) pairs, `digits` the pattern's digit count. */
export const groupingOf = (
  at: ReadonlyArray<readonly [number, string]>,
  digits: number,
): Grouping => {
  const [first] = at;
  if (first === undefined) return { kind: "none" };
  const size = Math.min(...at.map(([point]) => point));
  const positions = HashSet.fromIterable(at.map(([point]) => point));
  const regular =
    at.every(([point, character]) => character === first[1] && point % size === 0) &&
    Array.makeBy(Math.max(0, Math.ceil(digits / size) - 1), (index) => (index + 1) * size)
      .filter((point) => point < digits)
      .every((point) => HashSet.has(positions, point));
  return regular ? { kind: "regular", size, separator: first[1] } : { kind: "fixed", at };
};

/**
 * A decimal digit pattern (F&O 3.1 §4.6.1), or `undefined` when the token
 * is not a valid one: it must have a mandatory digit, all of one family,
 * any `#` before them, and separators neither at either end nor adjacent.
 */
export const digitPattern = (token: string): DigitPattern | undefined => {
  const cs = Array.fromIterable(token);
  // The token as digits and separators, never two separators together or one at an end.
  const signs = cs
    .map((character) => (isDigitSign(character) ? "d" : isAlphanumeric(character) ? "x" : "s"))
    .join("");
  const digits = cs.filter(isDigitSign);
  const zeros = HashSet.fromIterable(
    digits.filter((digit) => digit !== "#").map((digit) => zeroOf(digit.codePointAt(0) ?? 0) ?? 0),
  );
  const [zero] = zeros;
  if (
    !/^d+(?:sd+)*$/.test(signs) ||
    !/^#*[^#]+$/u.test(digits.join("")) ||
    zero === undefined ||
    HashSet.size(zeros) > 1
  )
    return undefined;
  const optional = digits.filter((digit) => digit === "#").length;
  // Each separator's position: the digits to its right.
  const at = cs.flatMap((character, index) =>
    isDigitSign(character)
      ? []
      : [[cs.slice(index + 1).filter(isDigitSign).length, character] as const],
  );
  return {
    zero,
    mandatory: digits.length - optional,
    optional,
    grouping: groupingOf(at, digits.length),
  };
};

/** ASCII digits in a digit family. */
export const toFamily = (digits: string, zero: number): string =>
  zero === 0x30
    ? digits
    : globalThis.Array.from(digits, (text) =>
        text >= "0" && text <= "9" ? String.fromCodePoint(zero + text.charCodeAt(0) - 0x30) : text,
      ).join("");

/** `digits` (one digit per element, most significant first) with the grouping's separators inserted. */
export const insertGrouping = (digits: ReadonlyArray<string>, grouping: Grouping): string => {
  if (grouping.kind === "none") return digits.join("");
  const count = digits.length;
  const separatorAt = (fromRight: number): string | undefined =>
    grouping.kind === "regular"
      ? fromRight % grouping.size === 0
        ? grouping.separator
        : undefined
      : grouping.at.find(([point]) => point === fromRight)?.[1];
  return digits
    .map((digit, index) => {
      const fromRight = count - index - 1;
      const sep = fromRight > 0 ? separatorAt(fromRight) : undefined;
      return sep === undefined ? digit : digit + sep;
    })
    .join("");
};

/** A non-negative integer in a digit pattern: zero-padded to the mandatory digits, in the family, grouped. */
const formatDigits = (count: bigint, pattern: DigitPattern): string => {
  const plain = count.toString().padStart(pattern.mandatory, "0");
  return insertGrouping(globalThis.Array.from(toFamily(plain, pattern.zero)), pattern.grouping);
};

// -----------------------------------------------------------------------------
// The other sequences
// -----------------------------------------------------------------------------

/** A numbering sequence a format token selects. */
export type Numbering =
  | { readonly _tag: "Digits"; readonly pattern: DigitPattern }
  | { readonly _tag: "Alphabetic"; readonly letters: ReadonlyArray<string> }
  | { readonly _tag: "Roman"; readonly upper: boolean }
  | { readonly _tag: "Words"; readonly style: "lower" | "upper" | "title" }
  | { readonly _tag: "Table"; readonly entries: ReadonlyArray<readonly [number, number, number]> };

/** The format token `1`, the fallback for every sequence this implementation does not support. */
export const decimal: Numbering = {
  _tag: "Digits",
  pattern: { zero: 0x30, mandatory: 1, optional: 0, grouping: { kind: "none" } },
};

const range = (from: number, to: number, skip: ReadonlyArray<number> = []): ReadonlyArray<string> =>
  Array.makeBy(to - from + 1, (index) => from + index)
    .filter((cp) => !skip.includes(cp))
    .map((cp) => String.fromCodePoint(cp));

/** Alphabetic sequences, by their first letter. */
const alphabets = /*#__PURE__*/ HashMap.make(
  ["A", range(0x41, 0x5a)],
  ["a", range(0x61, 0x7a)],
  // Greek, without the code point U+03A2 (unassigned) and final sigma.
  ["Α", range(0x391, 0x3a9, [0x3a2])],
  ["α", range(0x3b1, 0x3c9, [0x3c2])],
);

/**
 * Sequences of single characters for the numbers in a range, by their
 * first character: (first number, last number, code point of the first).
 */
const tables = /*#__PURE__*/ HashMap.make<
  ReadonlyArray<readonly [string, ReadonlyArray<readonly [number, number, number]>]>
>(
  [
    "①",
    [
      [0, 0, 0x24ea],
      [1, 20, 0x2460],
      [21, 35, 0x3251],
      [36, 50, 0x32b1],
    ],
  ],
  ["⑴", [[1, 20, 0x2474]]],
  ["⒈", [[1, 20, 0x2488]]],
);

/**
 * The sequence a primary format token selects (F&O 3.1 §4.6.1): `undefined`
 * when the token contains a digit but is not a valid decimal digit pattern
 * (`err:FODF1310` to `fn:format-integer`). A token this implementation
 * does not support selects {@link decimal}.
 */
export const sequenceOf = (token: string): Numbering | undefined => {
  if (/\p{Nd}/u.test(token)) {
    const pattern = digitPattern(token);
    return pattern === undefined ? undefined : { _tag: "Digits", pattern };
  }
  const letters = HashMap.get(alphabets, token);
  if (Option.isSome(letters)) return { _tag: "Alphabetic", letters: letters.value };
  const entries = HashMap.get(tables, token);
  if (Option.isSome(entries)) return { _tag: "Table", entries: entries.value };
  if (token === "I" || token === "i") return { _tag: "Roman", upper: token === "I" };
  if (token === "W") return { _tag: "Words", style: "upper" };
  if (token === "w") return { _tag: "Words", style: "lower" };
  if (token === "Ww") return { _tag: "Words", style: "title" };
  return decimal;
};

/** Bijective base-N numbering: `a` … `z`, `aa`, `ab`, …. */
const alphabetic = (count: bigint, letters: ReadonlyArray<string>): string => {
  if (count <= 0n) return "";
  const base = BigInt(letters.length);
  return alphabetic((count - 1n) / base, letters) + (letters[Number((count - 1n) % base)] ?? "");
};

const romanDigits: ReadonlyArray<readonly [number, string]> = [
  [1000, "m"],
  [900, "cm"],
  [500, "d"],
  [400, "cd"],
  [100, "c"],
  [90, "xc"],
  [50, "l"],
  [40, "xl"],
  [10, "x"],
  [9, "ix"],
  [5, "v"],
  [4, "iv"],
  [1, "i"],
];

const roman = (count: number): string =>
  Array.reduce(romanDigits, { out: "", rest: count }, ({ out, rest }, [value, letters]) => ({
    out: out + letters.repeat(Math.floor(rest / value)),
    rest: rest % value,
  })).out;

// -----------------------------------------------------------------------------
// English words
// -----------------------------------------------------------------------------

const ones: ReadonlyArray<string> = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];

const tens: ReadonlyArray<string> = [
  "",
  "",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
];

const scales: ReadonlyArray<string> = [
  "",
  "thousand",
  "million",
  "billion",
  "trillion",
  "quadrillion",
  "quintillion",
  "sextillion",
  "septillion",
  "octillion",
  "nonillion",
  "decillion",
];

/** 1 to 999 in words. */
const belowThousand = (count: number): string => {
  const hundreds = Math.floor(count / 100);
  const rest = count % 100;
  const restWords =
    rest === 0
      ? ""
      : rest < 20
        ? (ones[rest] ?? "")
        : `${tens[Math.floor(rest / 10)] ?? ""}${rest % 10 === 0 ? "" : `-${ones[rest % 10] ?? ""}`}`;
  if (hundreds === 0) return restWords;
  return `${ones[hundreds] ?? ""} hundred${rest === 0 ? "" : ` and ${restWords}`}`;
};

/** A positive integer's groups of three digits, least significant first. */
const thousands = (count: bigint): ReadonlyArray<number> =>
  count === 0n ? [] : [Number(count % 1000n), ...thousands(count / 1000n)];

/** A non-negative integer in English words: `one thousand nine hundred and ninety-one`. */
const englishWords = (count: bigint): string => {
  if (count === 0n) return "zero";
  const groups = thousands(count);
  if (groups.length > scales.length) return count.toString();
  const parts = groups
    .map((group, index) => [group, index] as const)
    .filter(([group]) => group > 0)
    .toReversed()
    .map(
      ([group, index]) => `${belowThousand(group)}${index === 0 ? "" : ` ${scales[index] ?? ""}`}`,
    );
  const last = groups[0] ?? 0;
  // "two thousand and one": a last group below a hundred joins the rest with "and".
  return parts.length > 1 && last > 0 && last < 100
    ? `${parts.slice(0, -1).join(" ")} and ${parts[parts.length - 1] ?? ""}`
    : parts.join(" ");
};

const ordinalWords = /*#__PURE__*/ HashMap.make(
  ["one", "first"],
  ["two", "second"],
  ["three", "third"],
  ["five", "fifth"],
  ["eight", "eighth"],
  ["nine", "ninth"],
  ["twelve", "twelfth"],
);

/** The English ordinal of a number in words: its last word made ordinal (`twenty-first`, `hundredth`). */
const ordinalOfWords = (words: string): string => {
  const match = /^(.*?)([a-z]+)$/.exec(words);
  if (match === null) return words;
  const [, head = "", last = ""] = match;
  const ordinal = Option.getOrElse(HashMap.get(ordinalWords, last), () =>
    last.endsWith("y") ? `${last.slice(0, -1)}ieth` : `${last}th`,
  );
  return head + ordinal;
};

/** The English ordinal suffix of a number: `st`, `nd`, `rd` or `th`. */
const ordinalSuffix = (count: bigint): string => {
  const teen = count % 100n;
  if (teen >= 11n && teen <= 13n) return "th";
  const last = count % 10n;
  return last === 1n ? "st" : last === 2n ? "nd" : last === 3n ? "rd" : "th";
};

const styled = (words: string, style: "lower" | "upper" | "title"): string =>
  style === "upper"
    ? words.toUpperCase()
    : style === "title"
      ? words.replace(/[a-z]+/g, (word) =>
          word === "and" ? word : word[0]?.toUpperCase() + word.slice(1),
        )
      : words;

/** The digit pattern of a decimal sequence; `undefined` for the others. */
export const patternOf = (sequence: Numbering): DigitPattern | undefined =>
  Match.valueTags(sequence, {
    Digits: ({ pattern }) => pattern,
    Alphabetic: () => undefined,
    Roman: () => undefined,
    Words: () => undefined,
    Table: () => undefined,
  });

/**
 * A non-negative integer in a numbering sequence, as an ordinal (in
 * English) when `ordinal` is set. A number outside a sequence's range is
 * written with {@link decimal}.
 */
export const formatInSequence = (count: bigint, sequence: Numbering, ordinal: boolean): string =>
  Match.valueTags(sequence, {
    Digits: ({ pattern }) => {
      const digits = formatDigits(count, pattern);
      return ordinal ? digits + ordinalSuffix(count) : digits;
    },
    Alphabetic: ({ letters }) =>
      count === 0n ? formatInSequence(count, decimal, ordinal) : alphabetic(count, letters),
    Roman: ({ upper }) => {
      if (count === 0n || count >= 4000n) return formatInSequence(count, decimal, ordinal);
      const romanText = roman(Number(count));
      return upper ? romanText.toUpperCase() : romanText;
    },
    Words: ({ style }) => {
      const words = englishWords(count);
      return styled(ordinal ? ordinalOfWords(words) : words, style);
    },
    Table: ({ entries }) => {
      const entry = entries.find(([lo, hi]) => count >= BigInt(lo) && count <= BigInt(hi));
      return entry === undefined
        ? formatInSequence(count, decimal, ordinal)
        : String.fromCodePoint(entry[2] + Number(count) - entry[0]);
    },
  });
