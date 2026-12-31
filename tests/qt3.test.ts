/**
 * Conformance gate against the W3C QT3 test suite (XPath 3.1 and XQuery 3.1;
 * a vendored selection, see `tests/fixtures/qt3/README.md`). The harness that
 * runs it (`tests/support/qt3.ts`) is tested in `tests/qt3-harness.test.ts`.
 *
 * Each run is one language, as the suite's guide asks: XQuery 3.1 (`XQ31`)
 * and XPath 3.1 (`XP31`), each over the tests whose dependencies it meets.
 * `tests/known-failures/qt3.json` names every test expected to fail, keyed by
 * language, test set and test (such as `XQ31 fn-abs/fn-absint1args-1`), and
 * records how many tests of each language run: the gate fails when a test
 * outside the list fails, or a listed one passes. `QT3_REPORT=1` prints the
 * failures with their reasons, every test set's counts and the run as a new
 * list.
 *
 * The engine is the library's own evaluator (`xqueryEngine`): each test's
 * query is compiled as XQuery or XPath and evaluated with `XQuery.evaluate`.
 * Constructs it does not implement yet count as failures, never as errors a
 * test may expect.
 */
import { assert, expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Fixtures from "./support/fixtures.ts";
import {
  type Engine,
  notApplicable,
  xqueryEngine,
  readCatalog,
  loadDocuments,
  runTest,
  SPECS,
  type Spec,
  type TestCase,
  type TestSet,
  type Verdict,
} from "./support/qt3.ts";
import * as KnownFailures from "./support/knownFailures.ts";
import { reportRequested } from "./support/report.ts";

/** The engine under test. */
const ENGINE: Engine = xqueryEngine;

interface Counts {
  readonly runnable: number;
  readonly passing: number;
}

const readKnownFailures = Fixtures.readText(
  new URL("./known-failures/", import.meta.url),
  "qt3.json",
).pipe(Effect.flatMap(Schema.decodeUnknownEffect(KnownFailures.KnownFailures)));

/** A test's name in the list. */
const nameOf = (verdict: Verdict): string => `${verdict.spec} ${verdict.set}/${verdict.name}`;

/** The verdicts of every runnable test of one language. */
const runSpec = (
  spec: Spec,
  tests: ReadonlyArray<TestCase>,
  documents: Parameters<typeof runTest>[3],
) =>
  Effect.forEach(
    tests.filter((test) => Option.isNone(notApplicable(spec, test))),
    (test) => runTest(ENGINE, spec, test, documents),
    { concurrency: 1 },
  );

/** Runnable and passing counts for every test set (zero for one with no runnable tests). */
const countsBySet = (
  sets: ReadonlyArray<TestSet>,
  verdicts: ReadonlyArray<Verdict>,
): Record<string, Counts> => {
  const counts = Record.fromEntries(
    sets.map((set): readonly [string, Counts] => [set.name, { runnable: 0, passing: 0 }]),
  );
  verdicts.forEach((verdict) => {
    const count = counts[verdict.set];
    if (count !== undefined)
      counts[verdict.set] = {
        runnable: count.runnable + 1,
        passing: count.passing + (Option.isNone(verdict.failure) ? 1 : 0),
      };
  });
  return counts;
};

/** The catalog, read once for the tests of the block that provides it. */
class Catalog extends Context.Service<Catalog, Effect.Success<ReturnType<typeof readCatalog>>>()(
  "tests/qt3/Catalog",
) {
  static readonly layer = Layer.effect(Catalog, readCatalog()).pipe(
    Layer.provideMerge(Fixtures.layer),
  );
}

const total = (counts: Record<string, Counts>): Counts =>
  Array.reduce(Record.values(counts), { runnable: 0, passing: 0 }, (accumulated, value) => ({
    runnable: accumulated.runnable + value.runnable,
    passing: accumulated.passing + value.passing,
  }));

/**
 * The report prints to the real console, so the test services are left out.
 * Reading the catalog is the block's setup, which can take a while on a loaded
 * machine or under coverage.
 */
layer(Catalog.layer, { excludeTestServices: true, timeout: Duration.minutes(5) })(
  "W3C QT3 conformance",
  (it) => {
    it.effect(
      "matches the known-failure list",
      () =>
        Effect.gen(function* () {
          const started = performance.now();
          const known = yield* readKnownFailures;
          const sets = yield* Catalog;
          const tests = sets.flatMap((set) => set.cases);
          const documents = yield* loadDocuments(tests);
          const results = yield* Effect.forEach(
            SPECS,
            (spec) => runSpec(spec, tests, documents).pipe(Effect.map((vs) => [spec, vs] as const)),
            { concurrency: 1 },
          );
          const seconds = ((performance.now() - started) / 1000).toFixed(1);
          const counts = Record.fromEntries(
            results.map(([spec, verdicts]) => [spec, countsBySet(sets, verdicts)] as const),
          );
          const totals = {
            sets: sets.length,
            ...Record.fromEntries(
              results.map(([spec, verdicts]) => [spec, verdicts.length] as const),
            ),
          };
          const outcomes = results.flatMap(([, verdicts]) =>
            verdicts.map((verdict) =>
              KnownFailures.outcome(Option.some(nameOf(verdict)), verdict.failure),
            ),
          );
          const report = yield* reportRequested("QT3_REPORT");
          const cases = sets.reduce((result, set) => result + set.cases.length, 0);
          yield* Effect.all(
            [
              report
                ? Console.log(
                    results
                      .flatMap(([, verdicts]) =>
                        verdicts.flatMap((verdict) =>
                          Option.toArray(
                            Option.map(verdict.failure, (field) => `${nameOf(verdict)}: ${field}`),
                          ),
                        ),
                      )
                      .join("\n"),
                  )
                : Effect.void,
              report
                ? Console.log(
                    sets
                      .map(
                        (set) =>
                          `${set.name}: ${SPECS.map((spec) => {
                            const current = counts[spec]?.[set.name] ?? { runnable: 0, passing: 0 };
                            return `${spec} ${current.passing}/${current.runnable}`;
                          }).join(", ")} of ${set.cases.length}`,
                      )
                      .join("\n"),
                  )
                : Effect.void,
              report ? Console.log(KnownFailures.encode(totals, outcomes)) : Effect.void,
              Console.log(
                `qt3: ${sets.length} test sets, ${cases} test cases, ${seconds}s; ` +
                  SPECS.map((spec) => {
                    const totalResult = total(counts[spec] ?? {});
                    return `${spec} ${totalResult.passing} passing of ${totalResult.runnable} runnable`;
                  }).join(", "),
              ),
            ],
            { concurrency: 1 },
          );
          expect(KnownFailures.diff(known, totals, outcomes)).toEqual([]);
        }),
      300_000,
    );

    it.effect(
      "reads the catalog: every vendored test set, with dependencies and environments",
      () =>
        Effect.gen(function* () {
          const sets = yield* Catalog;
          expect(sets.length).toBeGreaterThan(400);
          const abs = Array.findFirst(sets, (set) => set.name === "fn-abs");
          assert(Option.isSome(abs));
          const first = abs.value.cases[0];
          assert.isDefined(first);
          expect(first.name).toBe("fn-absint1args-1");
          assert(first.query._tag === "Inline");
          expect(first.query.text).toBe(`fn:abs(xs:int("-2147483648"))`);
          assert(Result.isSuccess(first.environment));
          expect(Option.getOrNull(first.environment.success.name)).toBe("empty");
          // A test that needs schema import doesn't apply.
          const schemaTest = Array.findFirst(
            sets.flatMap((set) => set.cases),
            (testCase) =>
              testCase.dependencies.some(
                (dependency) =>
                  dependency.type === "feature" && dependency.value === "schemaImport",
              ),
          );
          assert(Option.isSome(schemaTest));
          expect(Option.isSome(notApplicable("XQ31", schemaTest.value))).toBe(true);
        }),
    );
  },
);
