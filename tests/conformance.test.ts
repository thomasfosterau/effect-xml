/**
 * Conformance gate against the official html5lib `tree-construction` tests
 * (vendored under `tests/fixtures/html5lib/`).
 *
 * Every case runs: documents through `Html.parseDocument`, `#document-fragment`
 * cases through `Html.parseDocumentFragment` in their context element, and
 * `#script-on` cases with the scripting flag set. This asserts a pass-count
 * **baseline**: the count may go up freely, but a regression fails the build.
 * Update `BASELINE` upward whenever a change improves the pass rate (and
 * `RUNNABLE` when fixtures are added). Every `.dat` file in the fixtures
 * directory is picked up automatically.
 */
/// <reference types="vite-plus/client" />
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import { Html } from "../src/index.ts";
import * as Option from "effect/Option";
import type { SaxError } from "../src/Error.ts";
import {
  type Html5libTest,
  parseDat,
  serializeFragment,
  serializeTree,
  serializeXmlFragment,
  serializeXmlTree,
} from "./support/html5lib.ts";

/** Every `.dat` fixture's text, keyed by its path relative to this file. */
const SOURCES = import.meta.glob<string>("./fixtures/html5lib/*.dat", {
  query: "?raw",
  import: "default",
  eager: true,
});

interface Fixture {
  /** The file name without `.dat`. */
  readonly file: string;
  readonly content: string;
}

/** The fixture files in name order. */
const FILES: ReadonlyArray<Fixture> = Array.sort(
  Array.map(Record.toEntries(SOURCES), ([path, content]): Fixture => ({
    file: path.replace(/^.*\//, "").replace(/\.dat$/, ""),
    content,
  })),
  Order.mapInput(Order.String, (fixture: Fixture) => fixture.file),
);

// Observed pass count over the runnable (supported-feature) subset.
const BASELINE = 1405;
const RUNNABLE = 1405;

/** A file's cases. */
const runnableTests = (content: string): ReadonlyArray<Html5libTest> => parseDat(content);

/**
 * Parse a case as html5lib says: a `#document-fragment` case in its context
 * element, a `#script-on` case with scripting enabled (a case with neither
 * script flag runs with scripting off), and render the result in html5lib
 * notation.
 */
const parseCase = (html5libTest: Html5libTest): Effect.Effect<string, SaxError> => {
  const scripting = html5libTest.scriptMode === "on";
  return Option.match(html5libTest.fragmentContext, {
    onNone: () =>
      Html.parseDocument(html5libTest.data, { scripting }).pipe(Effect.map(serializeTree)),
    onSome: (context) =>
      Html.parseDocumentFragment(html5libTest.data, { context, scripting }).pipe(
        Effect.map(serializeFragment),
      ),
  });
};

/** A case's tree converted with `Html.toXml`, in html5lib notation: the same as {@link parseCase}'s. */
const parseCaseAsXml = (
  html5libTest: Html5libTest,
): Effect.Effect<readonly [string, string], SaxError> => {
  const scripting = html5libTest.scriptMode === "on";
  return Option.match(html5libTest.fragmentContext, {
    onNone: () =>
      Html.parseDocument(html5libTest.data, { scripting }).pipe(
        Effect.map((doc) => [serializeTree(doc), serializeXmlTree(Html.toXml(doc))] as const),
      ),
    onSome: (context) =>
      Html.parseDocumentFragment(html5libTest.data, { context, scripting }).pipe(
        Effect.map(
          (nodes) => [serializeFragment(nodes), serializeXmlFragment(Html.toXml(nodes))] as const,
        ),
      ),
  });
};

/** Our tree for a case in html5lib notation, or `THREW: <message>` when parsing failed. */
const render = (html5libTest: Html5libTest): Effect.Effect<string> =>
  Effect.map(
    Effect.exit(parseCase(html5libTest)),
    Exit.match({
      onSuccess: (tree) => tree,
      onFailure: (cause) => {
        const error = Cause.squash(cause);
        return "THREW: " + (Predicate.isError(error) ? error.message : String(error));
      },
    }),
  );

describe("html5lib tree-construction conformance", () => {
  // The summary goes to the real console, which `it.effect` replaces.
  it.live("meets the pass-count baseline", () =>
    Effect.gen(function* () {
      const perFile = yield* Effect.forEach(
        FILES,
        ({ file, content }) =>
          Effect.gen(function* () {
            const tests = runnableTests(content);
            const passed = yield* Effect.filter(tests, (html5libTest) =>
              Effect.map(render(html5libTest), (tree) => tree === html5libTest.document),
            );

            return { file, runnable: tests.length, passed: passed.length };
          }),
        { concurrency: 1 },
      );
      const runnable = Array.reduce(perFile, 0, (total, field) => total + field.runnable);
      const passed = Array.reduce(perFile, 0, (total, field) => total + field.passed);

      yield* Console.log(
        `html5lib: ${passed}/${runnable} passed (${((100 * passed) / runnable).toFixed(1)}%)\n` +
          Array.map(perFile, (field) => `${field.file}: ${field.passed}/${field.runnable}`).join(
            "\n",
          ),
      );

      expect(runnable).toBe(RUNNABLE);
      expect(passed).toBeGreaterThanOrEqual(BASELINE);
    }),
  );

  it.effect("Html.toXml keeps every case's tree", () =>
    Effect.gen(function* () {
      const differing = yield* Effect.filter(
        Array.flatMap(FILES, ({ content }) => runnableTests(content)),
        (html5libTest) => Effect.map(parseCaseAsXml(html5libTest), ([html, xml]) => html !== xml),
      );
      expect(Array.map(differing, (html5libTest) => html5libTest.data)).toEqual([]);
    }),
  );

  it.effect("never throws on any supported case", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.filter(
        Array.flatMap(FILES, ({ content }) => runnableTests(content)),
        // Should always produce a tree, even for malformed input.
        (html5libTest) => Effect.map(Effect.result(parseCase(html5libTest)), Result.isFailure),
      );
      expect(Array.map(failed, (html5libTest) => html5libTest.data)).toEqual([]);
    }),
  );
});
