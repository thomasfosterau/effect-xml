/**
 * Library modules and `import module`: sources given at compile time
 * (`CompileOptions.modules`) or fetched through the `Resolver`, `%private`,
 * cyclic imports, and the static errors of imports (`XQST0034`, `XQST0048`,
 * `XQST0049`, `XQST0059`, `XQST0088`).
 */
import { assert, describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { XQuery } from "../src/index.ts";
import { some } from "./support/narrow.ts";

const left = "urn:a";
const right = "urn:b";

const libA = `module namespace a = "${left}";
import module namespace b = "${right}";
declare variable $a:greeting := "hello";
declare %private function a:secret() { "secret" };
declare function a:greet($who) { $a:greeting || ", " || $who || b:mark() };
declare function a:reveal() { a:secret() };`;

const libB = `module namespace b = "${right}";
import module namespace a = "${left}";
declare function b:mark() { "!" };
declare function b:twice() { a:greet("b") || a:greet("b") };`;

const sourcesOf = (uri: string): ReadonlyArray<XQuery.ModuleSource> =>
  uri === left ? [{ text: libA }] : uri === right ? [{ text: libB }] : [];

const modules = { [left]: sourcesOf(left), [right]: sourcesOf(right) };

const contextLibrary = (declaration: string): XQuery.CompileOptions["modules"] => ({
  "urn:ctx": [{ text: `module namespace c = "urn:ctx"; ${declaration}` }],
});

const contextCode = (declaration: string): Option.Option<string> =>
  compileCode(`import module namespace c = "urn:ctx"; 1`, contextLibrary(declaration));

const compileCode = (
  query: string,
  given: XQuery.CompileOptions["modules"] = modules,
): Option.Option<string> =>
  Result.match(XQuery.compile(query, { modules: given }), {
    onFailure: (error) => Option.some(error.code.local),
    onSuccess: () => Option.none(),
  });

const evaluate = (query: string, resolver?: XQuery.ResourceResolver) =>
  Effect.gen(function* () {
    const run = XQuery.evaluate(query);
    return yield* Effect.exit(
      resolver === undefined ? run : Effect.provideService(run, XQuery.Resolver, resolver),
    );
  });

const strings = (exit: Exit.Exit<XQuery.Sequence, XQuery.XQueryError>): ReadonlyArray<string> => {
  assert(Exit.isSuccess(exit), Exit.isFailure(exit) ? String(exit.cause) : "");
  return exit.value.map((item) => (XQuery.isAtomic(item) ? XQuery.atomicString(item) : item._tag));
};

const failure = (exit: Exit.Exit<XQuery.Sequence, XQuery.XQueryError>): string => {
  assert(Exit.isFailure(exit));
  return some(Exit.findErrorOption(exit)).code.local;
};

const fetching: XQuery.ResourceResolver = {
  ...XQuery.staticResolver({}),
  module: (uri) => Effect.succeed(sourcesOf(uri)),
};

describe("import module", () => {
  it.effect("modules given at compile time, importing each other in a cycle", () =>
    Effect.gen(function* () {
      const query = XQuery.compile(
        `import module namespace a = "${left}"; import module namespace b = "${right}"; (a:greet("you"), b:twice())`,
        { modules },
      );
      assert(Result.isSuccess(query), Result.isFailure(query) ? query.failure.message : "");
      expect(strings(yield* Effect.exit(XQuery.evaluate(query.success)))).toEqual([
        "hello, you!",
        "hello, b!hello, b!",
      ]);
    }),
  );

  it.effect("modules fetched through the Resolver, transitively", () =>
    Effect.gen(function* () {
      expect(
        strings(yield* evaluate(`import module namespace a = "${left}"; a:greet("x")`, fetching)),
      ).toEqual(["hello, x!"]);
      expect(failure(yield* evaluate(`import module namespace a = "${left}"; a:greet("x")`))).toBe(
        "XQST0059",
      );
    }),
  );

  it.effect("%private functions are not visible outside their module", () =>
    Effect.gen(function* () {
      expect(compileCode(`import module namespace a = "${left}"; a:secret()`)).toEqual(
        Option.some("XPST0017"),
      );
      expect(compileCode(`import module namespace a = "${left}"; a:reveal()`)).toEqual(
        Option.none(),
      );
      expect(
        strings(yield* evaluate(`import module namespace a = "${left}"; a:reveal()`, fetching)),
      ).toEqual(["secret"]);
    }),
  );

  it("a library module can't give the context item a value", () => {
    expect(contextCode("declare context item as xs:integer := 17;")).toEqual(
      Option.some("XQST0113"),
    );
    expect(contextCode("declare context item external := 17;")).toEqual(Option.some("XQST0113"));
    expect(contextCode("declare context item as xs:integer external;")).toEqual(Option.none());
  });

  it("whitespace in a namespace URI literal is normalized", () => {
    const lib = `module namespace t = "  urn:a  b "; declare function t:ok() { "ok" };`;
    const given = { "urn:a b": [{ text: lib }] };
    expect(compileCode(`import module namespace t = "urn:a   b"; t:ok()`, given)).toEqual(
      Option.none(),
    );
  });

  it("the static errors of imports", () => {
    expect(compileCode(`import module namespace c = "urn:c"; 1`)).toEqual(Option.some("XQST0059"));
    expect(
      compileCode(`import module namespace a = "${left}"; declare function a:greet($x) { 1 }; 1`),
    ).toEqual(Option.some("XQST0034"));
    expect(
      compileCode(`import module namespace a = "${left}"; declare variable $a:greeting := 1; 1`),
    ).toEqual(Option.some("XQST0049"));
    expect(
      compileCode(`import module namespace c = "urn:c"; 1`, {
        "urn:c": [{ text: `module namespace c = "urn:c"; declare function a:f() { 1 };` }],
      }),
    ).toEqual(Option.some("XPST0081"));
    expect(
      compileCode(`import module namespace c = "urn:c"; 1`, {
        "urn:c": [
          {
            text: `module namespace c = "urn:c"; declare namespace d = "urn:d"; declare function d:f() { 1 };`,
          },
        ],
      }),
    ).toEqual(Option.some("XQST0048"));
    expect(
      compileCode(`import module namespace c = "urn:c"; 1`, {
        "urn:c": [{ text: `module namespace c = "";` }],
      }),
    ).toEqual(Option.some("XQST0088"));
    // Without module sources, an imported namespace is not checked until evaluation.
    expect(Result.isSuccess(XQuery.compile(`import module namespace c = "urn:c"; c:f()`))).toBe(
      true,
    );
  });
});
