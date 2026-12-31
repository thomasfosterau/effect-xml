/**
 * Conformance gate against the W3C XML Conformance Test Suite (a vendored
 * selection: XML 1.0 5th edition and Namespaces in XML 1.0, no external
 * entities; see `tests/fixtures/xmlconf/README.md`).
 *
 * Each document is parsed from its bytes, once with `dtd: "internal"` and once
 * with the default options:
 * - `not-wf` documents must fail;
 * - `valid` and `invalid` ones must parse (the parser doesn't validate), and
 *   where the suite gives an expected output, the document's canonical form
 *   must match it.
 *
 * By default entities are not expanded and attributes take no defaults, so
 * that run fails the `valid` and `invalid` documents that need either.
 *
 * The gate compares against `tests/known-failures/xmlconf.json` (and
 * `xmlconf-default.json`), which names
 * every check expected to fail, keyed by check kind and test id (such as
 * `output: valid-sa-069`), plus how many checks of each kind run: it fails
 * when a check outside the list fails, when a listed check passes, or when
 * fewer checks run than the list records. Set `XMLCONF_REPORT=1` to list the
 * failing tests.
 */
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Xml } from "../src/index.ts";
import * as Fixtures from "./support/fixtures.ts";
import * as KnownFailures from "./support/knownFailures.ts";
import { reportRequested } from "./support/report.ts";
import { canonical, readManifest, type XmlconfTest } from "./support/xmlconf.ts";
import { maybe } from "./support/maybe.ts";

const FIXTURES = new URL("./fixtures/xmlconf/", import.meta.url);
const KNOWN_FAILURES = new URL("./known-failures/", import.meta.url);

/** The kinds of check a document can produce; also the prefix of its name in the known-failure list. */
type Count = "not-wf" | "valid" | "invalid" | "output";

/** One counted outcome of a test (none when it died), and why it failed if it did. */
interface Check {
  readonly count: Option.Option<Count>;
  /** The list key, `"<kind>: <id>"`; `none` for a defect, which can never be listed. */
  readonly name: Option.Option<string>;
  readonly passed: boolean;
  readonly failure: string;
}

/** A string as a JSON literal, for failure reports. */
const quote = Schema.encodeSync(Schema.fromJsonString(Schema.String));

const check = (
  target: XmlconfTest,
  count: Option.Option<Count>,
  passed: boolean,
  failure: string,
): Check => ({
  count,
  name: Option.map(count, (current) => `${current}: ${target.id}`),
  passed,
  failure,
});

/** Parse one test's document and check the outcome against its type. */
const run = Effect.fnUntraced(function* (target: XmlconfTest, options: Xml.ParseOptions) {
  const bytes = yield* Fixtures.readBytes(FIXTURES, target.uri);
  const exit = yield* Effect.exit(
    Xml.parseBytes(bytes, { ...options, ...maybe("namespaces", target.namespaces) }),
  );
  // A defect (thrown, not a typed failure) never counts as a pass.
  if (Exit.isFailure(exit) && !Cause.hasFails(exit.cause))
    return [
      check(
        target,
        Option.none(),
        false,
        `${target.id} (${target.type}): threw ${String(Cause.squash(exit.cause))}`,
      ),
    ];
  if (target.type === "not-wf")
    return [
      check(
        target,
        Option.some("not-wf"),
        Exit.isFailure(exit),
        `${target.id} (not-wf): parsed — ${target.description}`,
      ),
    ];
  const key: Count = target.type === "valid" ? "valid" : "invalid";
  if (Exit.isFailure(exit)) {
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    return [
      check(
        target,
        Option.some(key),
        false,
        `${target.id} (${target.type}): ${error?.message ?? String(error)}`,
      ),
    ];
  }
  if (target.output === undefined) return [check(target, Option.some(key), true, "")];
  const expected = yield* Fixtures.readText(FIXTURES, target.output);

  const got = canonical(exit.value);
  return [
    check(target, Option.some(key), true, ""),
    check(
      target,
      Option.some("output"),
      got === expected,
      `${target.id} (output): ${quote(got)} ≠ ${quote(expected)}`,
    ),
  ];
});

const tally = (checks: ReadonlyArray<Check>, passing: boolean): Record<Count, number> => {
  const counted = (key: Count) =>
    checks.filter((current) => Option.contains(current.count, key) && (!passing || current.passed))
      .length;
  return {
    "not-wf": counted("not-wf"),
    valid: counted("valid"),
    invalid: counted("invalid"),
    output: counted("output"),
  };
};

/**
 * The file's fixture services (the file system), built once for the block.
 * The report prints to the real console, so the test services are left out.
 */
layer(Fixtures.layer, { excludeTestServices: true })("W3C XML conformance", (it) => {
  it.effect.each([
    { name: 'dtd: "internal"', list: "xmlconf.json", options: { dtd: "internal" } },
    { name: "the default options", list: "xmlconf-default.json", options: {} },
  ] as const)(
    "matches the known-failure list with $name",
    ({ name, list, options }) =>
      Effect.gen(function* () {
        const known = yield* Fixtures.readText(KNOWN_FAILURES, list).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(KnownFailures.KnownFailures)),
        );
        const checks = yield* readManifest(FIXTURES).pipe(
          Effect.flatMap((tests) =>
            Effect.forEach(tests, (test) => run(test, options), { concurrency: 8 }),
          ),
          Effect.map(Array.flatten),
        );
        const passed = tally(checks, true);
        const totals = tally(checks, false);
        const failures = checks
          .filter((current) => !current.passed)
          .map((current) => current.failure);
        if (yield* reportRequested("XMLCONF_REPORT")) yield* Console.log(failures.join("\n"));
        yield* Console.log(
          `xmlconf (${name}): not-wf ${passed["not-wf"]}/${totals["not-wf"]}, valid ${passed.valid}/${totals.valid}, ` +
            `invalid ${passed.invalid}/${totals.invalid}, output ${passed.output}/${totals.output}`,
        );
        const problems = KnownFailures.diff(
          known,
          totals,
          checks.map((current) =>
            KnownFailures.outcome(
              current.name,
              current.passed ? Option.none() : Option.some(current.failure),
            ),
          ),
        );
        expect(problems).toEqual([]);
      }),
    120_000,
  );
});
