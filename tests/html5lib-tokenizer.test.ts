/**
 * Conformance gate against the official html5lib `tokenizer` tests (vendored
 * under `tests/fixtures/html5lib-tokenizer/`), alongside the tree-construction
 * gate in `conformance.test.ts`.
 *
 * Only tests that start in the data state are run: the SAX stream always
 * starts there. Parse errors aren't compared; a DOCTYPE's force-quirks flag
 * is (html5lib's `correctness`, its negation).
 *
 * The gate compares against `tests/known-failures/html5lib.json`, which names
 * every test expected to fail — by fixture file, the test's position in that
 * file and its description — plus how many tests run: it fails when a test
 * outside the list fails, when a listed test passes, or when fewer tests run
 * than the list records. Set `HTML5LIB_REPORT=1` to list the failing tests.
 */
/// <reference types="vite-plus/client" />
import * as Option from "effect/Option";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { Sax } from "../src/index.ts";
import type { SaxError } from "../src/Error.ts";
import * as Fixtures from "./support/fixtures.ts";
import * as KnownFailures from "./support/knownFailures.ts";
import { reportRequested } from "./support/report.ts";

/** Every `.test` fixture's text, keyed by its path relative to this file. */
const SOURCES = import.meta.glob<string>("./fixtures/html5lib-tokenizer/*.test", {
  query: "?raw",
  import: "default",
  eager: true,
});

const KNOWN_FAILURES = new URL("./known-failures/", import.meta.url);

type Token = ReadonlyArray<Schema.Json>;

const TokenizerTest = Schema.Struct({
  description: Schema.String,
  input: Schema.String,
  output: Schema.Array(Schema.Array(Schema.Json)),
  initialStates: Schema.optional(Schema.Array(Schema.String)),
  doubleEscaped: Schema.optional(Schema.Boolean),
});
type TokenizerTest = typeof TokenizerTest.Type;

/** A fixture file: its tests are under `tests`, or `xmlViolationTests`. */
const Suite = Schema.fromJsonString(
  Schema.Struct({
    tests: Schema.optional(Schema.Array(TokenizerTest)),
    xmlViolationTests: Schema.optional(Schema.Array(TokenizerTest)),
  }),
);
type Suite = typeof Suite.Type;

const decodeSuite = Schema.decodeUnknownSync(Suite);

/** Tokens as JSON text, for failure reports. */
const TokensJson = Schema.fromJsonString(Schema.Array(Schema.Array(Schema.Json)));
type TokensJson = typeof TokensJson.Type;
const encodeTokens = Schema.encodeSync(TokensJson);

const unescape = (text: string): string =>
  text.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));

const isJsonArray = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value);
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);

const unescapeJson = (value: Schema.Json): Schema.Json =>
  Predicate.isString(value)
    ? unescape(value)
    : isJsonArray(value)
      ? value.map(unescapeJson)
      : isJsonObject(value)
        ? Record.fromEntries(
            Record.toEntries(value).map(([key, item]) => [unescape(key), unescapeJson(item)]),
          )
        : value;

/** A `doubleEscaped` test with its `\uXXXX` escapes decoded. */
const unescapeTest = (target: TokenizerTest): TokenizerTest => ({
  ...target,
  description: unescape(target.description),
  input: unescape(target.input),
  output: target.output.map((token) => token.map(unescapeJson)),
});

const isCharacter = (token?: Token): token is readonly ["Character", string] =>
  token?.[0] === "Character" && Predicate.isString(token[1]);

/** Merge adjacent character tokens. */
const mergeCharacters = (ts: ReadonlyArray<Token>): Array<Token> =>
  ts.reduce<Array<Token>>((out, token) => {
    const last = out.at(-1);
    if (isCharacter(token) && isCharacter(last))
      out[out.length - 1] = ["Character", last[1] + token[1]];
    else out.push(token);
    return out;
  }, []);

/** The first value of each attribute name (html5lib drops repeats). */
const attributesOf = (attributes: ReadonlyArray<Sax.Attribute>): Record<string, string> =>
  Record.fromEntries(
    attributes.toReversed().map((attribute) => [attribute.name, attribute.value] as const),
  );

/** Our events in html5lib's token format, with adjacent character tokens merged. */
const tokens = (input: string): Effect.Effect<Array<Token>, SaxError> =>
  Effect.map(Sax.collect(input, { mode: "html" }), (events) =>
    mergeCharacters(
      events.flatMap(
        Match.valueTags({
          StartElement: (ev): ReadonlyArray<Token> => [
            ev.selfClosing
              ? ["StartTag", ev.name, attributesOf(ev.attributes), true]
              : ["StartTag", ev.name, attributesOf(ev.attributes)],
          ],
          EndElement: (ev): ReadonlyArray<Token> => [["EndTag", ev.name]],
          Text: (ev): ReadonlyArray<Token> => [["Character", ev.data]],
          CData: (ev): ReadonlyArray<Token> => [["Character", ev.data]],
          Comment: (ev): ReadonlyArray<Token> => [["Comment", ev.data]],
          Doctype: (ev): ReadonlyArray<Token> => [
            [
              "DOCTYPE",
              ev.name,
              Option.getOrNull(ev.publicId),
              Option.getOrNull(ev.systemId),
              !ev.forceQuirks,
            ],
          ],
          ProcessingInstruction: (): ReadonlyArray<Token> => [],
          XmlDeclaration: (): ReadonlyArray<Token> => [],
        }),
      ),
    ),
  );

/** html5lib's expected tokens, merged. */
const expected = (output: ReadonlyArray<Token>): Array<Token> => mergeCharacters(output);

/**
 * The tests of each fixture file, in file-name order, that start in the data
 * state — each with its position in the file before filtering, so the name
 * matches the fixture.
 */
const runnable: ReadonlyArray<readonly [file: string, index: number, test: TokenizerTest]> =
  Array.sort(
    Record.toEntries(SOURCES),
    Order.mapInput(Order.String, ([path]: readonly [string, string]) => path),
  ).flatMap(([path, content]) => {
    const file = path.slice(path.lastIndexOf("/") + 1);
    const suite: Suite = decodeSuite(content);
    return (suite.tests ?? suite.xmlViolationTests ?? [])
      .map((target, index) => [file, index, target] as const)
      .filter(
        ([, , target]) =>
          target.initialStates === undefined || target.initialStates.includes("Data state"),
      )
      .map(
        ([field, index, target]) =>
          [field, index, target.doubleEscaped === true ? unescapeTest(target) : target] as const,
      );
  });

/** The test's outcome: its name in the known-failure list, and why it fails, if it does. */
const failure = (
  file: string,
  index: number,
  target: TokenizerTest,
): Effect.Effect<KnownFailures.Outcome> =>
  Effect.map(Effect.exit(tokens(target.input)), (got) => {
    const name = `${file}#${index}: ${target.description}`;
    const want = expected(target.output);
    if (Exit.isFailure(got))
      return KnownFailures.outcome(
        Option.some(name),
        Option.some(`${name}: threw ${String(got.cause)}`),
      );
    return Equal.equals(got.value, want)
      ? KnownFailures.outcome(Option.some(name), Option.none())
      : KnownFailures.outcome(
          Option.some(name),
          Option.some(`${name}: ${encodeTokens(got.value)} ≠ ${encodeTokens(want)}`),
        );
  });

/**
 * The file's fixture services (the file system), built once for the block.
 * The report prints to the real console, so the test services are left out.
 */
layer(Fixtures.layer, { excludeTestServices: true })("html5lib tokenizer conformance", (it) => {
  it.effect("matches the known-failure list", () =>
    Effect.gen(function* () {
      const known = yield* Fixtures.readText(KNOWN_FAILURES, "html5lib.json").pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(KnownFailures.KnownFailures)),
      );
      const results = yield* Effect.forEach(
        runnable,
        ([file, index, target]) => failure(file, index, target),
        { concurrency: 1 },
      );
      const failures = results.flatMap((result) => Option.toArray(result.failure));
      const passed = results.length - failures.length;
      if (yield* reportRequested("HTML5LIB_REPORT")) yield* Console.log(failures.join("\n"));
      yield* Console.log(`html5lib tokenizer: ${passed}/${results.length}`);
      const problems = KnownFailures.diff(known, { runnable: results.length }, results);
      expect(problems).toEqual([]);
    }),
  );
});
