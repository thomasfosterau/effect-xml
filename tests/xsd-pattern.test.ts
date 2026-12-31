/**
 * XSD `pattern` facets, checked against the platform's `RegExp` on patterns
 * the two read alike, and on the ones `RegExp` can't finish.
 */
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Record from "effect/Record";
import { Xsd } from "../src/index.ts";

const schemaOf = (content: string) =>
  `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">${content}</xs:schema>`;

/** Whether a value is valid for a string type with this pattern. */
const validator = (pattern: string) =>
  Effect.map(
    Xsd.compile(
      schemaOf(
        `<xs:element name="v"><xs:simpleType><xs:restriction base="xs:string">` +
          `<xs:pattern value="${pattern}"/></xs:restriction></xs:simpleType></xs:element>`,
      ),
    ),
    (model) => (value: string) =>
      Effect.map(Effect.exit(Xsd.parse(model, `<v>${value}</v>`)), Exit.isSuccess),
  );

/** Pseudo-random integers below `n`, the same every run. */
const random = (seed: number) => {
  let state = seed;
  return (count: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return (state >>> 8) % count;
  };
};

/** A pattern over `a` and `b`, nested at most `depth` deep. */
const patternOf = (next: (n: number) => number, depth: number): string => {
  const atom = () =>
    depth > 0 && next(3) === 0
      ? `(${patternOf(next, depth - 1)})`
      : (["a", "b", "[ab]"][next(3)] ?? "a");
  const quantifier = () =>
    ["", "", "", "?", "*", "+", "{2}", "{0,2}", "{1,3}", "{2,}", "{0}"][next(11)] ?? "";
  const branch = () => Array.makeBy(next(4) + 1, () => atom() + quantifier()).join("");
  return next(4) === 0 ? `${branch()}|${next(5) === 0 ? "" : branch()}` : branch();
};

/** Every string of `a`s and `b`s up to seven long. */
const subjects = Array.makeBy(255, (index) => (index + 1).toString(2).slice(1)).map((bits) =>
  bits.replaceAll("0", "a").replaceAll("1", "b"),
);

/**
 * An element `p<i>` per pattern, whose value is a string where the pattern
 * matches, and a list where it doesn't.
 */
const sorting = (patterns: ReadonlyArray<string>) =>
  schemaOf(
    `<xs:simpleType name="list"><xs:list itemType="xs:string"/></xs:simpleType>` +
      `<xs:element name="all"><xs:complexType><xs:sequence>` +
      patterns
        .map(
          (pattern, index) =>
            `<xs:element name="p${index}" maxOccurs="unbounded"><xs:simpleType>` +
            `<xs:union><xs:simpleType><xs:restriction base="xs:string"><xs:pattern value="${pattern}"/>` +
            `</xs:restriction></xs:simpleType><xs:simpleType><xs:restriction base="list"/></xs:simpleType></xs:union>` +
            `</xs:simpleType></xs:element>`,
        )
        .join("") +
      `</xs:sequence></xs:complexType></xs:element>`,
  );

describe("XSD patterns", () => {
  it.effect("match what RegExp matches", () =>
    Effect.gen(function* () {
      const next = random(7);
      const patterns = Array.makeBy(400, () => patternOf(next, 3));
      const model = yield* Xsd.compile(sorting(patterns));
      const { value } = yield* Xsd.parse(
        model,
        `<all>${patterns.map((_, index) => subjects.map((subject) => `<p${index}>${subject}</p${index}>`).join("")).join("")}</all>`,
      );
      const expected = Record.fromEntries(
        patterns.map((pattern, index) => {
          const regex = new RegExp(`^(?:${pattern})$`, "v");
          return [
            `p${index}`,
            subjects.map((subject) =>
              regex.test(subject) ? subject : Array.filter([subject], (item) => item !== ""),
            ),
          ];
        }),
      );
      expect(value).toEqual(expected);
    }),
  );

  it.effect.each([
    ["[a-z-[aeiou]]+", "xyz", "xaz"],
    ["\\i\\c*", "a-1", "1a"],
    ["\\p{IsGreek}{2}", "αβ", "αb"],
    [".", "😀", "\n"],
    ["^a$", "^a$", "a"],
    ["(|a)b", "b", "a"],
  ] as const)("%s matches %s and not %s", ([pattern, yes, no]) =>
    Effect.gen(function* () {
      const valid = yield* validator(pattern);
      expect(yield* valid(yes)).toBe(true);
      expect(yield* valid(no)).toBe(false);
    }),
  );

  it.effect.each([
    ["([a-z0-9]+-?)*[a-z0-9]+", "a", "!"],
    ["(a*)*", "a", "b"],
    ["(a|a)*", "a", "b"],
    ["(a?){0,1000000000}", "a", "b"],
    ["a*a*a*a*a*b", "a", "c"],
    ["(.*,)*x", "a,", "y"],
    ["(a|b)*a(a|b){12}", "ab", "c"],
  ] as const)("%s takes linear time", ([pattern, repeated, last]) =>
    // Any of these would take a backtracking engine longer than the test may run.
    Effect.gen(function* () {
      const valid = yield* validator(pattern);
      expect(yield* valid(repeated.repeat(20_000) + last)).toBe(false);
    }),
  );

  it.effect("go on matching when the automaton is too large to keep", () =>
    Effect.gen(function* () {
      const counted = yield* validator("[ab]{0,150000}c");
      const text = "a".repeat(150_000);
      expect(yield* counted(`${text}c`)).toBe(true);
      expect(yield* counted(`${text}ac`)).toBe(false);
      expect(yield* counted("bc")).toBe(true);
      const many = yield* validator("(a|b)*a(a|b){20}");
      const next = random(3);
      const noise = Array.makeBy(20_000, () => (next(2) === 0 ? "a" : "b")).join("");
      expect(yield* many(`${noise}a${"b".repeat(20)}`)).toBe(true);
      expect(yield* many(`${noise}b${"b".repeat(20)}`)).toBe(false);
    }),
  );

  it.effect("compile when too long for RegExp", () =>
    Effect.gen(function* () {
      const valid = yield* validator("([a-z]+-?|\\d{2,4})*".repeat(5000));
      expect(yield* valid("abc-12")).toBe(true);
      expect(yield* valid("abc-1")).toBe(false);
    }),
  );
});
