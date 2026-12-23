/**
 * Known-failure lists for the conformance gates. A gate keeps a checked-in
 * JSON file (`tests/known-failures/<suite>.json`) naming the tests expected to
 * fail, and fails when a test outside the list fails (a regression) or a
 * listed test passes (a fix: remove it from the list). The file also records
 * how many tests run, so a fixture that silently stops loading is caught.
 * Nothing here knows about any particular suite.
 */
import * as Arr from "effect/Array";
import * as Eq from "effect/Equal";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as R from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/**
 * A gate's checked-in list: `totals` says how many tests run, keyed however
 * the suite counts them, and `failures` is the sorted names of the tests
 * expected to fail.
 */
export const KnownFailures = Schema.fromJsonString(
  Schema.Struct({
    totals: Schema.Record(Schema.String, Schema.Int),
    failures: Schema.Array(Schema.String),
  }),
);
export type KnownFailures = typeof KnownFailures.Type;

/**
 * One test's outcome: `name` identifies it in the list, `failure` says why it
 * failed (`Option.none()` when it passed). A defect has no name: it can never
 * be listed, and always fails the gate.
 */
export interface Outcome {
  readonly name: Option.Option<string>;
  readonly failure: Option.Option<string>;
}

export const outcome = (name: Option.Option<string>, failure: Option.Option<string>): Outcome => ({
  name,
  failure,
});

/** The names of the tests that failed, but for defects. */
const failed = (outcomes: ReadonlyArray<Outcome>): ReadonlyArray<string> =>
  Arr.filterMap(outcomes, (o) =>
    Option.isSome(o.failure) && Option.isSome(o.name)
      ? Result.succeed(o.name.value)
      : Result.failVoid,
  );

/** The list that would accept this run as it is, as the file's JSON: for a gate's report. */
export const encode = (
  totals: Readonly<Record<string, number>>,
  outcomes: ReadonlyArray<Outcome>,
): string =>
  Schema.encodeSync(KnownFailures)({
    totals,
    failures: Arr.sort(failed(outcomes), Order.String),
  });

/**
 * Compare a run against the checked-in list. Returns the problems, empty when
 * the gate holds: a test that failed but is not listed, a listed test that
 * passed, a wrong number of tests run, or an unsorted list.
 */
export const diff = (
  expected: KnownFailures,
  totals: Readonly<Record<string, number>>,
  outcomes: ReadonlyArray<Outcome>,
): ReadonlyArray<string> => {
  const unsorted = Eq.equals(expected.failures, Arr.sort(expected.failures, Order.String))
    ? []
    : ["the known-failure list is not sorted"];
  const keys = Arr.sort(Arr.dedupe([...R.keys(expected.totals), ...R.keys(totals)]), Order.String);
  const wrongTotals = keys.flatMap((key) => {
    const want = expected.totals[key] ?? 0;
    const got = totals[key] ?? 0;
    return got === want ? [] : [`${key}: ${got} tests ran, the list expects ${want}`];
  });
  const failing = failed(outcomes);
  const unexpected = Arr.filterMap(outcomes, (o) => {
    if (Option.isNone(o.failure)) return Result.failVoid;
    if (Option.isNone(o.name))
      return Result.succeed(`defect, which can never be listed: ${o.failure.value}`);
    return Arr.contains(expected.failures, o.name.value)
      ? Result.failVoid
      : Result.succeed(`unexpected failure: ${o.name.value}: ${o.failure.value}`);
  });
  const fixed = Arr.filterMap(expected.failures, (name) =>
    Arr.contains(failing, name)
      ? Result.failVoid
      : Result.succeed(`listed as a known failure but passes — remove it: ${name}`),
  );
  return Arr.sort([...unsorted, ...wrongTotals, ...unexpected, ...fixed], Order.String);
};
