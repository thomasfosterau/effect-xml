/**
 * The parse-only pass over the W3C QT3 test suite: every runnable test's
 * query is compiled (`XQuery.compile` for XQuery 3.1, `XQuery.XPath.compile`
 * for XPath 3.1) in its environment's static context, without evaluating it,
 * and the result is compared with what the test expects.
 *
 * Two checks of each test, `syntax` and `static`. Those expected to fail are
 * named in `tests/known-failures/qt3-parse.json`, keyed by language, check,
 * test set and test (such as `XQ31 static: fn-abs/fn-absint1args-1`): the gate
 * fails when a check outside the list fails, or a listed one passes.
 *
 * - `syntax`: the parser agrees with the test about `XPST0003`. A test that
 *   expects only `XPST0003` must fail with it, and every other test must not
 *   (unless it accepts `XPST0003` as one outcome).
 * - `static`: compiling agrees with the test: a static error is one the test
 *   accepts, and a query that compiles is one that can succeed or fail only
 *   when evaluated.
 *
 * `QT3_REPORT=1` prints the disagreements with their reasons, and the run as a
 * new list.
 */
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { XQuery } from "../src/index.ts";
import * as Fixtures from "./support/fixtures.ts";
import {
  Assertion,
  type Environment,
  notApplicable,
  readCatalog,
  SPECS,
  type Spec,
  type TestCase,
} from "./support/qt3.ts";
import * as KnownFailures from "./support/knownFailures.ts";
import { reportRequested } from "./support/report.ts";
import { maybe } from "./support/maybe.ts";

const readKnownFailures = Fixtures.readText(
  new URL("./known-failures/", import.meta.url),
  "qt3-parse.json",
).pipe(Effect.flatMap(Schema.decodeUnknownEffect(KnownFailures.KnownFailures)));

/** What a test's expected result allows: the error codes it accepts, and whether a value is one of its outcomes. */
interface Expected {
  readonly codes: ReadonlyArray<string>;
  readonly value: boolean;
}

/** No module sources yet: the fold over a query's modules starts here. */
const noModules: Record<string, ReadonlyArray<XQuery.ModuleSource>> = {};

/** No accepted outcome: the start of a union. */
const nothing: Expected = { codes: [], value: false };

/** The outcomes an assertion tree accepts: `any-of` is a union; anything but an error is a value. */
const expected = (value: Assertion): Expected =>
  Assertion.$match(value, {
    AnyOf: ({ of }) =>
      Array.reduce(of.map(expected), nothing, (accumulated, other): Expected => ({
        codes: [...accumulated.codes, ...other.codes],
        value: accumulated.value || other.value,
      })),
    Error: ({ code }) => ({ codes: [code.replace(/^err:/, "")], value: false }),
    AssertSerializationError: ({ code }) => ({ codes: [code.replace(/^err:/, "")], value: true }),
    AllOf: () => ({ codes: [], value: true }),
    Not: () => ({ codes: [], value: true }),
    Assert: () => ({ codes: [], value: true }),
    AssertEq: () => ({ codes: [], value: true }),
    AssertDeepEq: () => ({ codes: [], value: true }),
    AssertPermutation: () => ({ codes: [], value: true }),
    AssertStringValue: () => ({ codes: [], value: true }),
    AssertType: () => ({ codes: [], value: true }),
    AssertCount: () => ({ codes: [], value: true }),
    AssertBoolean: () => ({ codes: [], value: true }),
    AssertXml: () => ({ codes: [], value: true }),
    AssertSerialization: () => ({ codes: [], value: true }),
    SerializationMatches: () => ({ codes: [], value: true }),
    Unknown: () => ({ codes: [], value: true }),
  });

const isStatic = (code: string): boolean => /^(XPST|XQST)/.test(code);

/** An environment's variable names as Clark names, resolving prefixes against its namespaces. */
const clark = (environment: Environment, name: string): string => {
  const colon = name.indexOf(":");
  if (colon < 0) return name;
  const prefix = name.slice(0, colon);
  const uri = Option.getOrElse(
    Option.map(
      Array.findFirst(environment.namespaces, (namespace) => namespace.prefix === prefix),
      (binding) => binding.uri,
    ),
    () => "",
  );
  return `{${uri}}${name.slice(colon + 1)}`;
};

/** The static context a test's environment gives its query. */
const optionsOf = (
  testCase: TestCase,
  environment: Environment,
  modules: Readonly<Record<string, ReadonlyArray<XQuery.ModuleSource>>>,
): XQuery.CompileOptions => ({
  namespaces: Record.fromEntries(
    environment.namespaces.map((namespace) => [namespace.prefix, namespace.uri] as const),
  ),
  variables: [
    ...environment.params
      .filter((param) => !param.declared)
      .map((param) => clark(environment, param.name)),
    ...environment.sources.flatMap((source) =>
      Option.toArray(
        Option.map(
          Option.filter(source.role, (raw) => raw.startsWith("$")),
          (raw) => clark(environment, raw.slice(1)),
        ),
      ),
    ),
  ],
  ...maybe(
    "baseUri",
    Option.getOrElse(
      Option.getOrElse(environment.staticBaseUri, () => Option.some(testCase.base.href)),
      () => undefined,
    ),
  ),
  collations: environment.collations.map((collation) => collation.uri),
  modules,
});

interface Verdict {
  readonly set: string;
  readonly name: string;
  readonly syntax: Option.Option<string>;
  readonly static: Option.Option<string>;
}

/** The `err:` code compiling a query fails with, if it does. */
const compileCode = (
  spec: Spec,
  testCase: TestCase,
  query: string,
  modules: Readonly<Record<string, ReadonlyArray<XQuery.ModuleSource>>>,
): Option.Option<string> => {
  const options = Result.match(testCase.environment, {
    onFailure: (): XQuery.CompileOptions => ({ modules }),
    onSuccess: (environment) => optionsOf(testCase, environment, modules),
  });
  const compiled =
    spec === "XQ31" ? XQuery.compile(query, options) : XQuery.XPath.compile(query, options);
  return Result.match(compiled, {
    onFailure: (error) => Option.some(error.code.local),
    onSuccess: () => Option.none(),
  });
};

const accepts = (want: Expected, code: string): boolean =>
  Array.contains(want.codes, code) || Array.contains(want.codes, "*");

/** Whether the parser agrees about `XPST0003`. */
const syntaxAgrees = (want: Expected, code: Option.Option<string>): boolean => {
  const syntaxOnly =
    !want.value &&
    Array.isReadonlyArrayNonEmpty(want.codes) &&
    want.codes.every((character) => character === "XPST0003");
  return syntaxOnly
    ? Option.contains(code, "XPST0003")
    : !Option.contains(code, "XPST0003") || accepts(want, "XPST0003");
};

/** Whether compiling agrees: an accepted static error, or a query whose outcome is decided by evaluating it. */
const staticAgrees = (want: Expected, code: Option.Option<string>): boolean =>
  Option.match(code, {
    onSome: (character) => accepts(want, character),
    onNone: () =>
      want.value || want.codes.some((character) => character === "*" || !isStatic(character)),
  });

/** Compile one test's query and compare the result with what it expects. */
const judge = (
  spec: Spec,
  testCase: TestCase,
  query: string,
  modules: Readonly<Record<string, ReadonlyArray<XQuery.ModuleSource>>>,
): Verdict => {
  const code = compileCode(spec, testCase, query, modules);
  const want = expected(testCase.result);
  const why = `expected ${want.value ? "a value or " : ""}${want.codes.join(" | ") || "no error"}, got ${Option.getOrElse(code, () => "a query that compiles")}`;
  return {
    set: testCase.set,
    name: testCase.name,
    syntax: syntaxAgrees(want, code) ? Option.none() : Option.some(why),
    static: staticAgrees(want, code) ? Option.none() : Option.some(why),
  };
};

const runSpec = (spec: Spec, tests: ReadonlyArray<TestCase>) =>
  Effect.forEach(
    tests.filter((test) => Option.isNone(notApplicable(spec, test))),
    (test) =>
      Effect.all(
        [
          test.query._tag === "Inline"
            ? Effect.succeed(test.query.text)
            : Fixtures.readText(test.query.file, ""),
          // A module file the vendored selection lacks is left out (its import is XQST0059).
          Effect.forEach(
            test.modules,
            (module) =>
              Fixtures.readText(module.file, "").pipe(
                Effect.map((text) => [
                  { uri: module.uri, source: { text, location: module.file.href } },
                ]),
                Effect.orElseSucceed(() => []),
              ),
            { concurrency: 1 },
          ).pipe(Effect.map(Array.flatten)),
        ],
        { concurrency: 1 },
      ).pipe(
        Effect.map(([query, modules]) =>
          judge(
            spec,
            test,
            query,
            Array.reduce(modules, noModules, (acc, module) => ({
              ...acc,
              [module.uri]: [...(acc[module.uri] ?? []), module.source],
            })),
          ),
        ),
      ),
    { concurrency: 1 },
  );

/** The two checks of a test, as the gate lists them. */
const outcomesOf = (spec: Spec, verdict: Verdict): ReadonlyArray<KnownFailures.Outcome> => [
  KnownFailures.outcome(
    Option.some(`${spec} syntax: ${verdict.set}/${verdict.name}`),
    verdict.syntax,
  ),
  KnownFailures.outcome(
    Option.some(`${spec} static: ${verdict.set}/${verdict.name}`),
    verdict.static,
  ),
];

const agreeing = (verdicts: ReadonlyArray<Verdict>, check: "syntax" | "static"): string =>
  `${check} ${verdicts.filter((verdict) => Option.isNone(verdict[check])).length}/${verdicts.length}`;

/**
 * The file's fixture services (the file system), built once for the block.
 * The report prints to the real console, so the test services are left out.
 */
layer(Fixtures.layer, { excludeTestServices: true })("W3C QT3 parse-only pass", (it) => {
  it.effect(
    "matches the known-failure list",
    () =>
      Effect.gen(function* () {
        const started = performance.now();
        const known = yield* readKnownFailures;
        const sets = yield* readCatalog();
        const tests = sets.flatMap((set) => set.cases);
        const results = yield* Effect.forEach(
          SPECS,
          (spec) => Effect.map(runSpec(spec, tests), (vs) => [spec, vs] as const),
          { concurrency: 1 },
        );
        const seconds = ((performance.now() - started) / 1000).toFixed(1);
        const totals = {
          sets: sets.length,
          ...Record.fromEntries(
            results.map(([spec, verdicts]) => [spec, verdicts.length] as const),
          ),
        };
        const outcomes = results.flatMap(([spec, verdicts]) =>
          verdicts.flatMap((verdict) => outcomesOf(spec, verdict)),
        );
        if (yield* reportRequested("QT3_REPORT")) {
          yield* Console.log(
            outcomes
              .flatMap(({ name, failure }) =>
                Option.toArray(Option.zipWith(name, failure, (text, why) => `${text}: ${why}`)),
              )
              .join("\n"),
          );
          yield* Console.log(KnownFailures.encode(totals, outcomes));
        }
        yield* Console.log(
          `qt3 parse: ${seconds}s; ` +
            results
              .map(
                ([spec, verdicts]) =>
                  `${spec} ${agreeing(verdicts, "syntax")}, ${agreeing(verdicts, "static")}`,
              )
              .join("; "),
        );
        expect(KnownFailures.diff(known, totals, outcomes)).toEqual([]);
      }),
    300_000,
  );
});
