/**
 * A driver for the W3C QT3 test suite (XPath 3.1 / XQuery 3.1), vendored
 * under `tests/fixtures/qt3/` (see its README for the pinned commit and the
 * licence).
 *
 * It reads the catalog and the test sets with the library's own parser
 * (`Xml.parseBytes`), works out which tests apply to a run (one {@link Spec}
 * at a time, as the suite's guide asks, filtered by their dependencies and
 * what their environments need), builds each test's environment (source
 * documents, parameters, namespaces, collections, resources, modules, the
 * static base URI) and checks the result against every assertion kind the
 * catalog schema defines.
 *
 * The XQuery processor is a parameter: an {@link Engine}. Assertions that
 * need XPath (`assert`, `assert-eq`, `assert-deep-eq`, `assert-type`,
 * `assert-permutation`, `serialization-matches`) are evaluated by the same
 * engine with the result bound to `$result`; the structural ones
 * (`assert-empty`, `assert-count`, `assert-true` / `false`,
 * `assert-string-value`, `assert-xml`, `error`) are checked here against the
 * XDM model.
 */
import * as Array from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Encoding, Xml, XQuery } from "../../src/index.ts";
import { Namespaces } from "../../src/Name.ts";
import * as Fixtures from "./fixtures.ts";
import { maybe } from "./maybe.ts";

/** The vendored suite. */
const QT3 = new URL("../fixtures/qt3/", import.meta.url);

const NS = "http://www.w3.org/2010/09/qt-fots-catalog";

/** The catalog's directories that are vendored; test sets elsewhere (`app`, `ser`) are skipped. */
const VENDORED: ReadonlyArray<string> = ["fn", "op", "prod", "math", "map", "array", "xs", "misc"];

// -----------------------------------------------------------------------------
// What this implementation supports: every dependency decision is here.
// -----------------------------------------------------------------------------

/** The language a run tests: XQuery 3.1 or XPath 3.1. */
export type Spec = "XQ31" | "XP31";

export const SPECS: ReadonlyArray<Spec> = ["XQ31", "XP31"];

/**
 * Optional features (`<dependency type="feature">`), and whether this
 * implementation has them. A feature not listed is unsupported. Turning one
 * on adds its tests to the runnable counts, so the baselines only go up.
 */
const FEATURES: HashMap.HashMap<string, boolean> = /*#__PURE__*/ HashMap.make(
  ["higherOrderFunctions", true],
  ["moduleImport", true],
  ["arbitraryPrecisionDecimal", true],
  ["collection-stability", true],
  ["olson-timezone", true],
  ["non_empty_sequence_collection", true],
  // XPath only: a test that depends on it is compiled in the mode (`xpath1Compatibility`).
  ["xpath-1.0-compatibility", true],
  // UCA collations through `Intl.Collator`: parameters without an equivalent
  // fall back as `fallback=yes` says, and the stricter fallbacks
  // (`advanced-uca-fallback`) behave as the specification describes.
  ["simple-uca-fallback", true],
  ["advanced-uca-fallback", true],
  // Unsupported: schema awareness, static typing, the namespace axis, typed
  // data.
  ["schemaImport", false],
  ["schemaValidation", false],
  ["schema-location-hint", false],
  ["typedData", false],
  ["staticTyping", false],
  ["namespace-axis", false],
  ["non_unicode_codepoint_collation", false],
  // Unsupported for now: candidates for later phases.
  ["serialization", false],
  ["infoset-dtd", false],
  ["fn-load-xquery-module", false],
  ["fn-format-integer-CLDR", false],
  // Out of scope: needs an XSLT processor, the network or a file system.
  ["fn-transform-XSLT", false],
  ["fn-transform-XSLT30", false],
  ["remote_http", false],
  ["directory-as-collection-uri", false],
);

/** The values of the other dependency types this implementation satisfies; any other type or value is unsatisfied. */
const SATISFIED: HashMap.HashMap<string, ReadonlyArray<string>> = /*#__PURE__*/ HashMap.make(
  ["xml-version", ["1.0", "1.0:5+"]],
  ["xsd-version", ["1.0"]],
  ["language", ["en"]],
  ["default-language", ["en"]],
  ["unicode-normalization-form", ["NFC", "NFD", "NFKC", "NFKD"]],
  ["calendar", ["AD", "ISO"]],
  // The numbering sequences `fn:format-integer` supports beyond the ones every processor has.
  ["format-integer-sequence", ["١", "①", "⑴", "⒈", "Α", "α"]],
);

/** The UCA collation URIs (with any parameters) an environment may declare. */
const UCA = "http://www.w3.org/2013/collation/UCA";

/** The other collation URIs an environment may declare. */
const COLLATIONS: ReadonlyArray<string> = [
  "http://www.w3.org/2005/xpath-functions/collation/codepoint",
  "http://www.w3.org/2005/xpath-functions/collation/html-ascii-case-insensitive",
];

// -----------------------------------------------------------------------------
// The catalog model
// -----------------------------------------------------------------------------

/** One `<dependency>`: its `satisfied="false"` form asks for the feature to be absent. */
export interface Dependency {
  readonly type: string;
  readonly value: string;
  readonly satisfied: boolean;
}

/** A source document: the context item (`role="."`), a variable (`role="$name"`) or one `fn:doc` can load (`uri`). */
export interface Source {
  readonly role: Option.Option<string>;
  readonly file: URL;
  readonly uri: Option.Option<string>;
  readonly validation: Option.Option<string>;
}

/** A text resource for `fn:unparsed-text` and friends. */
export interface Resource {
  readonly file: URL;
  readonly uri: string;
  readonly mediaType: Option.Option<string>;
  readonly encoding: Option.Option<string>;
}

/** An external variable, bound to the value of an XPath expression or to a source document. */
export interface Param {
  readonly name: string;
  readonly select: Option.Option<string>;
  readonly as: Option.Option<string>;
  readonly declared: boolean;
  readonly source: Option.Option<string>;
}

/** A collection: its URI (`""` for the default collection), its documents and its queries. */
export interface Collection {
  readonly uri: string;
  readonly sources: ReadonlyArray<Source>;
  readonly queries: ReadonlyArray<string>;
}

/** A namespace binding in the static context. */
export interface Binding {
  readonly prefix: string;
  readonly uri: string;
}

/** A decimal format: its name (`None` for the default) and its properties by attribute name. */
export interface DecimalFormat {
  /** The namespace URI is `""` for none, as in a Clark name. */
  readonly name: Option.Option<{ readonly namespace: string; readonly local: string }>;
  readonly properties: Readonly<Record<string, string>>;
}

/** A test environment: the static and dynamic context a test runs in. */
export interface Environment {
  readonly name: Option.Option<string>;
  readonly sources: ReadonlyArray<Source>;
  readonly resources: ReadonlyArray<Resource>;
  readonly params: ReadonlyArray<Param>;
  readonly namespaces: ReadonlyArray<Binding>;
  readonly schemas: number;
  readonly collections: ReadonlyArray<Collection>;
  readonly contextItem: Option.Option<string>;
  /** `None`: the default (the query's own URI); `Some(None)`: undefined (`#UNDEFINED`). */
  readonly staticBaseUri: Option.Option<Option.Option<string>>;
  readonly decimalFormats: ReadonlyArray<DecimalFormat>;
  readonly collations: ReadonlyArray<{ readonly uri: string; readonly isDefault: boolean }>;
}

/** An expected result: a tree of assertions. */
export type Assertion = Data.TaggedEnum<{
  AnyOf: { readonly of: ReadonlyArray<Assertion> };
  AllOf: { readonly of: ReadonlyArray<Assertion> };
  Not: { readonly of: Assertion };
  Assert: { readonly expr: string };
  AssertEq: { readonly expr: string };
  AssertDeepEq: { readonly expr: string };
  AssertPermutation: { readonly expr: string };
  AssertStringValue: { readonly expected: string; readonly normalizeSpace: boolean };
  AssertType: { readonly type: string };
  AssertCount: { readonly count: number };
  AssertBoolean: { readonly expected: boolean };
  AssertXml: { readonly expected: string; readonly ignorePrefixes: boolean };
  AssertSerialization: { readonly expected: string };
  SerializationMatches: { readonly regex: string; readonly flags: string };
  AssertSerializationError: { readonly code: string };
  Error: { readonly code: string };
  Unknown: { readonly element: string };
}>;

export const Assertion = Data.taggedEnum<Assertion>();

/** A library module a test imports. */
export interface Module {
  readonly uri: string;
  readonly file: URL;
}

/** One test case, with its test set's dependencies and environments resolved. */
export interface TestCase {
  readonly set: string;
  readonly name: string;
  /** The file the query is in: its URI is the static base URI by default. */
  readonly base: URL;
  /** The environment; a `Failure` names an environment the catalog doesn't define. */
  readonly environment: Result.Result<Environment, string>;
  readonly modules: ReadonlyArray<Module>;
  readonly dependencies: ReadonlyArray<Dependency>;
  readonly query:
    | { readonly _tag: "Inline"; readonly text: string }
    | { readonly _tag: "File"; readonly file: URL };
  readonly result: Assertion;
}

/** A test set and its test cases. */
export interface TestSet {
  readonly name: string;
  readonly file: string;
  readonly cases: ReadonlyArray<TestCase>;
}

// -----------------------------------------------------------------------------
// Reading the catalog
// -----------------------------------------------------------------------------

const attribute = (element: Xml.XmlElement, name: string): Option.Option<string> =>
  element.attribute(name);

const children = (element: Xml.XmlElement, local: string): ReadonlyArray<Xml.XmlElement> =>
  element.childElements(Option.some(NS), local);

const required = (element: Xml.XmlElement, name: string): string =>
  Option.getOrElse(attribute(element, name), () => "");

/**
 * A `<param>`'s name: in Clark notation (`{uri}local`) when its prefix is
 * declared on the element itself (`<param xmlns:test="…" name="test:x">`),
 * else as written, its prefix left to the environment's namespaces.
 */
const paramName = (element: Xml.XmlElement): string => {
  const name = required(element, "name");
  const colon = name.indexOf(":");
  if (colon < 0) return name;
  const prefix = name.slice(0, colon);
  return Option.match(
    Array.findFirst(
      element.attributes,
      (xmlAttribute) =>
        Option.contains(xmlAttribute.name.namespace, Namespaces.xmlns) &&
        xmlAttribute.name.local === prefix,
    ),
    {
      onNone: () => name,
      onSome: (xmlAttribute) => `{${xmlAttribute.value}}${name.slice(colon + 1)}`,
    },
  );
};

const readSource = (element: Xml.XmlElement, base: URL): Source => ({
  role: attribute(element, "role"),
  file: new URL(required(element, "file"), base),
  uri: attribute(element, "uri"),
  validation: attribute(element, "validation"),
});

/** The namespace bindings an element declares itself, for QName-valued attributes. */
const declared = (element: Xml.XmlElement, prefix: string): string =>
  Option.match(
    Array.findFirst(element.attributes, (xmlAttribute) =>
      prefix === ""
        ? xmlAttribute.name.qualified === "xmlns"
        : xmlAttribute.name.qualified === `xmlns:${prefix}`,
    ),
    { onNone: () => "", onSome: (xmlAttribute) => xmlAttribute.value },
  );

const readDecimalFormat = (element: Xml.XmlElement): DecimalFormat => ({
  name: Option.map(attribute(element, "name"), (raw) => {
    const colon = raw.indexOf(":");
    return colon < 0
      ? { namespace: "", local: raw }
      : { namespace: declared(element, raw.slice(0, colon)), local: raw.slice(colon + 1) };
  }),
  properties: Record.fromEntries(
    element.attributes
      .filter(
        (xmlAttribute) =>
          Option.isNone(xmlAttribute.name.prefix) &&
          xmlAttribute.name.local !== "name" &&
          xmlAttribute.name.local !== "xmlns",
      )
      .map((xmlAttribute) => [xmlAttribute.name.local, xmlAttribute.value]),
  ),
});

const readEnvironment = (element: Xml.XmlElement, base: URL): Environment => ({
  name: attribute(element, "name"),
  sources: children(element, "source").map((xmlElement) => readSource(xmlElement, base)),
  resources: children(element, "resource").map((xmlElement) => ({
    file: new URL(required(xmlElement, "file"), base),
    uri: required(xmlElement, "uri"),
    mediaType: attribute(xmlElement, "media-type"),
    encoding: attribute(xmlElement, "encoding"),
  })),
  params: children(element, "param").map((xmlElement) => ({
    name: paramName(xmlElement),
    select: attribute(xmlElement, "select"),
    as: attribute(xmlElement, "as"),
    declared: Option.contains(attribute(xmlElement, "declared"), "true"),
    source: attribute(xmlElement, "source"),
  })),
  namespaces: children(element, "namespace").map((xmlElement) => ({
    prefix: required(xmlElement, "prefix"),
    uri: required(xmlElement, "uri"),
  })),
  schemas: children(element, "schema").length,
  collections: children(element, "collection").map((xmlElement) => ({
    uri: required(xmlElement, "uri"),
    sources: children(xmlElement, "source").map((state) => readSource(state, base)),
    queries: children(xmlElement, "query").map((query) => query.textContent),
  })),
  contextItem: Option.flatMap(Array.head(children(element, "context-item")), (xmlElement) =>
    attribute(xmlElement, "select"),
  ),
  staticBaseUri: Option.map(Array.head(children(element, "static-base-uri")), (xmlElement) =>
    Option.filter(attribute(xmlElement, "uri"), (uri) => uri !== "#UNDEFINED"),
  ),
  decimalFormats: children(element, "decimal-format").map(readDecimalFormat),
  collations: children(element, "collation").map((xmlElement) => ({
    uri: required(xmlElement, "uri"),
    isDefault: Option.contains(attribute(xmlElement, "default"), "true"),
  })),
});

const readDependencies = (element: Xml.XmlElement): ReadonlyArray<Dependency> =>
  children(element, "dependency").map((xmlElement) => ({
    type: required(xmlElement, "type"),
    value: required(xmlElement, "value"),
    satisfied: !Option.contains(attribute(xmlElement, "satisfied"), "false"),
  }));

type ReadAssertion = (e: Xml.XmlElement) => Assertion;

const assertionKinds: HashMap.HashMap<string, ReadAssertion> = /*#__PURE__*/ HashMap.make<
  ReadonlyArray<readonly [string, ReadAssertion]>
>(
  ["any-of", (xmlElement) => Assertion.AnyOf({ of: xmlElement.elements.map(readAssertion) })],
  ["all-of", (xmlElement) => Assertion.AllOf({ of: xmlElement.elements.map(readAssertion) })],
  [
    "not",
    (xmlElement) =>
      Assertion.Not({
        of: Option.match(Array.head(xmlElement.elements), {
          onNone: () => Assertion.Unknown({ element: "not (empty)" }),
          onSome: readAssertion,
        }),
      }),
  ],
  ["assert", (xmlElement) => Assertion.Assert({ expr: xmlElement.textContent })],
  ["assert-eq", (xmlElement) => Assertion.AssertEq({ expr: xmlElement.textContent })],
  ["assert-deep-eq", (xmlElement) => Assertion.AssertDeepEq({ expr: xmlElement.textContent })],
  [
    "assert-permutation",
    (xmlElement) => Assertion.AssertPermutation({ expr: xmlElement.textContent }),
  ],
  [
    "assert-string-value",
    (xmlElement) =>
      Assertion.AssertStringValue({
        expected: xmlElement.textContent,
        normalizeSpace: Option.contains(attribute(xmlElement, "normalize-space"), "true"),
      }),
  ],
  ["assert-type", (xmlElement) => Assertion.AssertType({ type: xmlElement.textContent })],
  [
    "assert-count",
    (xmlElement) => Assertion.AssertCount({ count: Number(xmlElement.textContent.trim()) }),
  ],
  ["assert-empty", () => Assertion.AssertCount({ count: 0 })],
  ["assert-true", () => Assertion.AssertBoolean({ expected: true })],
  ["assert-false", () => Assertion.AssertBoolean({ expected: false })],
  [
    "assert-xml",
    (xmlElement) =>
      Assertion.AssertXml({
        expected: xmlElement.textContent,
        ignorePrefixes: Option.contains(attribute(xmlElement, "ignore-prefixes"), "true"),
      }),
  ],
  [
    "assert-serialization",
    (xmlElement) => Assertion.AssertSerialization({ expected: xmlElement.textContent }),
  ],
  [
    "serialization-matches",
    (xmlElement) =>
      Assertion.SerializationMatches({
        regex: xmlElement.textContent,
        flags: Option.getOrElse(attribute(xmlElement, "flags"), () => ""),
      }),
  ],
  [
    "assert-serialization-error",
    (xmlElement) => Assertion.AssertSerializationError({ code: required(xmlElement, "code") }),
  ],
  ["error", (xmlElement) => Assertion.Error({ code: required(xmlElement, "code") })],
);

/** An assertion element. Expected XML or serializations given as `file=` are read later, by {@link loadExpected}. */
const readAssertion = (element: Xml.XmlElement): Assertion =>
  Option.match(HashMap.get(assertionKinds, element.name.local), {
    onNone: () => Assertion.Unknown({ element: element.name.local }),
    onSome: (read) => read(element),
  });

/** The `file=` references of the assertions that compare against a file's contents. */
const expectedFiles = (
  element: Xml.XmlElement,
  base: URL,
): ReadonlyArray<readonly [Xml.XmlElement, URL]> => [
  ...Option.toArray(
    Option.map(attribute(element, "file"), (file) => [element, new URL(file, base)] as const),
  ),
  ...element.elements.flatMap((xmlElement) => expectedFiles(xmlElement, base)),
];

const latin1 = /*#__PURE__*/ new TextDecoder("latin1");

/** Whether the bytes contain `<!DOCTYPE` (in an ASCII-compatible encoding). */
const hasDoctype = (bytes: Uint8Array): boolean => latin1.decode(bytes).includes("<!DOCTYPE");

/**
 * Parse a fixture as XML, as the library reads a document's bytes. The
 * internal subset is read only when there is one: it costs a third of the
 * parse otherwise.
 */
const readXml = (file: URL) =>
  Fixtures.readBytes(file, "").pipe(
    Effect.flatMap((bytes) =>
      Xml.parseBytes(bytes, { dtd: hasDoctype(bytes) ? "internal" : "ignore" }),
    ),
  );

/**
 * Read an assertion, filling the expected text of `assert-xml`,
 * `assert-serialization` and `serialization-matches` from their `file=` when
 * they have one.
 */
const loadAssertion = Effect.fnUntraced(function* (element: Xml.XmlElement, base: URL) {
  const files = expectedFiles(element, base);
  const texts = yield* Effect.forEach(files, ([, file]) => Fixtures.readText(file, ""), {
    concurrency: 1,
  });

  const byElement = Array.zip(
    files.map(([xmlElement]) => xmlElement),
    texts,
  );
  const withFile = (xmlElement: Xml.XmlElement): Assertion => {
    const text = Option.map(
      Array.findFirst(byElement, ([candidate]) => candidate === xmlElement),
      ([, target]) => target,
    );
    if (Option.isNone(text)) return readAssertion(xmlElement);
    const kind = xmlElement.name.local;
    if (kind === "assert-xml")
      return Assertion.AssertXml({
        expected: text.value,
        ignorePrefixes: Option.contains(attribute(xmlElement, "ignore-prefixes"), "true"),
      });
    if (kind === "assert-serialization")
      return Assertion.AssertSerialization({ expected: text.value });
    if (kind === "serialization-matches")
      return Assertion.SerializationMatches({
        regex: text.value,
        flags: Option.getOrElse(attribute(xmlElement, "flags"), () => ""),
      });
    return readAssertion(xmlElement);
  };
  // Re-read containers so the file-backed leaves are the filled ones.
  const fill = (xmlElement: Xml.XmlElement): Assertion => {
    const kind = xmlElement.name.local;
    if (kind === "any-of") return Assertion.AnyOf({ of: xmlElement.elements.map(fill) });
    if (kind === "all-of") return Assertion.AllOf({ of: xmlElement.elements.map(fill) });
    if (kind === "not")
      return Option.match(Array.head(xmlElement.elements), {
        onNone: () => readAssertion(xmlElement),
        onSome: (inner) => Assertion.Not({ of: fill(inner) }),
      });
    return withFile(xmlElement);
  };
  return fill(element);
});

const readTestCase = Effect.fnUntraced(function* (
  element: Xml.XmlElement,
  set: string,
  base: URL,
  setDependencies: ReadonlyArray<Dependency>,
  environments: HashMap.HashMap<string, Environment>,
) {
  const name = required(element, "name");
  const environment: Result.Result<Environment, string> = Option.match(
    Array.head(children(element, "environment")),
    {
      onNone: () => Result.succeed(emptyEnvironment),
      onSome: (xmlElement) =>
        Option.match(attribute(xmlElement, "ref"), {
          onNone: () => Result.succeed(readEnvironment(xmlElement, base)),
          onSome: (ref) =>
            Result.fromOption(HashMap.get(environments, ref), () => `no environment "${ref}"`),
        }),
    },
  );
  const test = Array.head(children(element, "test"));
  const query = Option.match(
    Option.flatMap(test, (xmlElement) => attribute(xmlElement, "file")),
    {
      onNone: () =>
        ({
          _tag: "Inline",
          text: Option.match(test, {
            onNone: () => "",
            onSome: (xmlElement) => xmlElement.textContent,
          }),
        }) as const,
      onSome: (file) => ({ _tag: "File", file: new URL(file, base) }) as const,
    },
  );
  const resultElement = Array.head(children(element, "result"));
  const result = yield* Option.match(
    Option.flatMap(resultElement, (xmlElement) => Array.head(xmlElement.elements)),
    {
      onNone: () => Effect.succeed(Assertion.Unknown({ element: "result (empty)" })),
      onSome: (xmlElement) => loadAssertion(xmlElement, base),
    },
  );

  const testCase: TestCase = {
    set,
    name,
    base: Predicate.isTagged(query, "File") ? query.file : base,
    environment,
    modules: children(element, "module").map((xmlElement) => ({
      uri: required(xmlElement, "uri"),
      file: new URL(required(xmlElement, "file"), base),
    })),
    dependencies: [...setDependencies, ...readDependencies(element)],
    query,
    result,
  };
  return testCase;
});

const emptyEnvironment: Environment = {
  name: Option.some("empty"),
  sources: [],
  resources: [],
  params: [],
  namespaces: [],
  schemas: 0,
  collections: [],
  contextItem: Option.none(),
  staticBaseUri: Option.none(),
  decimalFormats: [],
  collations: [],
};

const environmentsOf = (root: Xml.XmlElement, base: URL): HashMap.HashMap<string, Environment> =>
  HashMap.fromIterable(
    children(root, "environment").flatMap((xmlElement) =>
      Array.fromOption(
        Option.map(
          attribute(xmlElement, "name"),
          (name) => [name, readEnvironment(xmlElement, base)] as const,
        ),
      ),
    ),
  );

const readTestSet = Effect.fnUntraced(function* (
  name: string,
  file: string,
  catalogEnvironments: HashMap.HashMap<string, Environment>,
) {
  const url = new URL(file, QT3);
  const doc = yield* readXml(url);
  const root = doc.root;
  // A test set's own environments shadow the catalog's.
  const environments = HashMap.union(catalogEnvironments, environmentsOf(root, url));
  const dependencies = readDependencies(root);
  const cases = yield* Effect.forEach(
    children(root, "test-case"),
    (tc) => readTestCase(tc, name, url, dependencies, environments),
    { concurrency: 1 },
  );

  const set: TestSet = { name, file, cases };
  return set;
});

/** Every vendored test set in catalog order, with its test cases. */
export const readCatalog = Effect.fnUntraced(function* () {
  const catalogUrl = new URL("catalog.xml", QT3);
  const catalog = yield* readXml(catalogUrl);
  const environments = environmentsOf(catalog.root, catalogUrl);
  const sets = children(catalog.root, "test-set").flatMap((xmlElement) => {
    const file = required(xmlElement, "file");
    return Array.contains(VENDORED, file.split("/")[0] ?? "")
      ? [[required(xmlElement, "name"), file] as const]
      : [];
  });
  return yield* Effect.forEach(sets, ([name, file]) => readTestSet(name, file, environments), {
    concurrency: 8,
  });
});

// -----------------------------------------------------------------------------
// Which tests apply
// -----------------------------------------------------------------------------

/** The versions of each language the suite knows. */
const versionsOf = (language: string): ReadonlyArray<number> =>
  language === "XP" ? [20, 30, 31] : language === "XQ" ? [10, 30, 31] : [];

/** Whether a `spec` dependency's value (`"XP30+ XQ31"`, …) covers `spec`. */
export const specApplies = (spec: Spec, value: string): boolean =>
  value
    .split(/\s+/)
    .filter((part) => part !== "")
    .some((token) => {
      const match = /^(XP|XQ|XT)(\d\d)(\+?)$/.exec(token);
      if (match === null || match[1] !== spec.slice(0, 2)) return false;
      const version = Number(match[2]);
      const target = Number(spec.slice(2));
      return (
        Array.contains(versionsOf(match[1] ?? ""), version) &&
        (match[3] === "+" ? version <= target : version === target)
      );
    });

const dependencySatisfied = (spec: Spec, dependency: Dependency): boolean => {
  if (dependency.type === "spec") return specApplies(spec, dependency.value);
  const has =
    dependency.type === "feature"
      ? Option.getOrElse(HashMap.get(FEATURES, dependency.value), () => false)
      : dependency.value.split(/\s+/).some((part) =>
          Array.contains(
            Option.getOrElse(HashMap.get(SATISFIED, dependency.type), () => []),
            part,
          ),
        );
  return has === dependency.satisfied;
};

/** What an environment needs beyond its test's dependencies: validated sources, schemas, other collations. */
const environmentNeeds = (environment: Environment): Option.Option<string> => {
  if (
    environment.schemas > 0 ||
    environment.sources.some((source) => Option.isSome(source.validation))
  )
    return Option.some("environment needs schema awareness");
  const collation = Array.findFirst(
    environment.collations,
    (current) =>
      !Array.contains(COLLATIONS, current.uri) &&
      current.uri !== UCA &&
      !current.uri.startsWith(`${UCA}?`),
  );
  return Option.map(collation, (current) => `environment needs the collation ${current.uri}`);
};

/** Why a test does not apply to a run of `spec`, or `None` when it is runnable. */
export const notApplicable = (spec: Spec, test: TestCase): Option.Option<string> => {
  // A test without a spec dependency applies to every language and version.
  const unmet = Array.findFirst(
    test.dependencies,
    (dependency) => !dependencySatisfied(spec, dependency),
  );
  if (Option.isSome(unmet))
    return Option.some(
      `${unmet.value.type} ${unmet.value.value}${unmet.value.satisfied ? "" : " (absent)"}`,
    );
  return Result.match(test.environment, {
    onFailure: () => Option.none(),
    onSuccess: environmentNeeds,
  });
};

// -----------------------------------------------------------------------------
// The engine under test
// -----------------------------------------------------------------------------

/** An external variable as the engine receives it. */
export interface Variable {
  /** The name as written (`x`, or `p:x` with `p` in {@link Request.namespaces}), or `{uri}x`. */
  readonly name: string;
  readonly value: XQuery.Sequence;
  /** Whether the query declares it (`declare variable $x external`); XPath queries never do. */
  readonly declared: boolean;
  /** The sequence type the catalog gives it, if any. */
  readonly type: Option.Option<string>;
}

/** A text resource's bytes, as `fn:unparsed-text` would fetch them. */
export interface LoadedResource {
  readonly bytes: Uint8Array;
  readonly mediaType: Option.Option<string>;
  readonly encoding: Option.Option<string>;
}

/** Everything one evaluation needs: the query and its static and dynamic context. */
export interface Request {
  readonly spec: Spec;
  readonly query: string;
  /** The static base URI: `None` when the environment makes it undefined. */
  readonly baseUri: Option.Option<string>;
  readonly namespaces: ReadonlyArray<Binding>;
  readonly contextItem: Option.Option<XQuery.Item>;
  readonly variables: ReadonlyArray<Variable>;
  /** Documents `fn:doc` can load, by absolute URI; a `Failure` is a document that isn't well-formed. */
  readonly documents: HashMap.HashMap<string, Result.Result<XQuery.XdmNode, string>>;
  /** Collections by absolute URI; `""` is the default collection. */
  readonly collections: HashMap.HashMap<string, XQuery.Sequence>;
  readonly resources: HashMap.HashMap<string, LoadedResource>;
  /**
   * A file of the vendored suite by absolute `file:` URI, for the texts a
   * query reads by a URI no environment declares as a resource (the
   * JSONTestSuite tests' `json-doc('JSONTestSuite/…')`, relative to their
   * test set). Fails for anything outside the suite.
   */
  readonly suiteFile: (uri: string) => Effect.Effect<Uint8Array, XQuery.XQueryError>;
  /** Library modules by target namespace, with their source text. */
  readonly modules: ReadonlyArray<{
    readonly uri: string;
    readonly location: string;
    readonly text: string;
  }>;
  readonly decimalFormats: ReadonlyArray<DecimalFormat>;
  readonly defaultCollation: Option.Option<string>;
  /** Whether the test asks for XPath 1.0 compatibility mode (the `xpath-1.0-compatibility` feature). */
  readonly xpath1Compatibility: boolean;
}

/** The engine can't run this yet: never a pass, whatever the test expects. */
class NotImplemented extends Schema.TaggedError<
  NotImplemented,
  { readonly brand: unique symbol }
>()("NotImplemented", {
  what: Schema.String,
}) {}

/** What an engine fails with: an XQuery error (which `error` assertions check) or {@link NotImplemented}. */
export type EngineError = XQuery.XQueryError | NotImplemented;

/** An XQuery 3.1 / XPath 3.1 processor under test. */
export interface Engine {
  /** Evaluate a query (XQuery for `XQ31`, XPath for `XP31`) to a sequence. */
  readonly evaluate: (request: Request) => Effect.Effect<XQuery.Sequence, EngineError>;
  /** Serialize a result with the serialization parameters the query declares. */
  readonly serialize: (
    request: Request,
    result: XQuery.Sequence,
  ) => Effect.Effect<string, EngineError>;
}

const isXQueryError = /*#__PURE__*/ Schema.is(XQuery.XQueryError);

/** A name as the catalog writes it (`x`, `p:x`), as a Clark name with the request's namespaces. */
const clarkOf = (request: Request, name: string): string => {
  if (name.startsWith("{")) return name;
  const colon = name.indexOf(":");
  if (colon < 0) return `{}${name}`;
  const prefix = name.slice(0, colon);
  const uri = request.namespaces.find((namespace) => namespace.prefix === prefix)?.uri ?? "";
  return `{${uri}}${name.slice(colon + 1)}`;
};

/** The resources a request makes available, served to the evaluator as they are asked for. */
const missing = (code: string, uri: string) =>
  Effect.fail(
    XQuery.xqueryError(code, `${uri === "" ? "the default collection" : uri} is not available`),
  );

/** The `charset` of a media type (`text/plain; charset=utf-16`). */
const charsetOf = (mediaType: string): Option.Option<string> =>
  Option.fromNullishOr(/;\s*charset\s*=\s*"?([^";\s]+)/i.exec(mediaType)?.[1]);

/**
 * A text resource decoded as F&O 3.1 §14.8.1 describes: the resource's
 * declared encoding (or its media type's charset), else the encoding asked
 * for, else a byte order mark or an XML declaration, else UTF-8. Bytes that
 * are invalid in it, or an unknown encoding, are `err:FOUT1190`.
 */
const decodeResource = (resource: LoadedResource, asked: Option.Option<string>) =>
  Encoding.decodeBytes(resource.bytes, {
    ...maybe(
      "encoding",
      Option.getOrUndefined(
        Option.orElse(resource.encoding, () => Option.flatMap(resource.mediaType, charsetOf)),
      ) ?? Option.getOrUndefined(asked),
    ),
  }).pipe(Effect.mapError((entry) => XQuery.xqueryError("FOUT1190", entry.message)));

const resolverOf = (request: Request): XQuery.ResourceResolver => {
  return {
    document: (uri) =>
      Option.match(HashMap.get(request.documents, uri), {
        onNone: () => missing("FODC0002", uri),
        onSome: (node) =>
          Effect.fromResult(
            Result.mapError(node, (reason) => XQuery.xqueryError("FODC0002", reason)),
          ),
      }),
    collection: (uri) =>
      Option.match(HashMap.get(request.collections, uri), {
        onNone: () => missing("FODC0002", uri),
        onSome: Effect.succeed,
      }),
    text: (uri, encoding) =>
      Option.match(HashMap.get(request.resources, uri), {
        onNone: () =>
          request
            .suiteFile(uri)
            .pipe(
              Effect.flatMap((bytes) =>
                decodeResource(
                  { bytes, mediaType: Option.none(), encoding: Option.none() },
                  encoding,
                ),
              ),
            ),
        onSome: (loadedResource) => decodeResource(loadedResource, encoding),
      }),
    module: (uri) =>
      Effect.succeed(
        request.modules
          .filter((module) => module.uri === uri)
          .map((module) => ({ text: module.text, location: module.location })),
      ),
  };
};

const isNotImplementedCode = (error: XQuery.XQueryError): boolean =>
  Option.contains(error.code.namespace, XQuery.ImplementationNamespace) &&
  error.code.local === "NotImplemented";

/**
 * Compiled queries by language, text and static context: assertions repeat
 * (`$result instance of xs:integer`, `deep-equal($result, …)`), and a query
 * compiled once is also evaluated from its cached program.
 */
let compiledQueries = HashMap.empty<string, Result.Result<XQuery.Query, XQuery.XQueryError>>();

const compileCached = (spec: Spec, query: string, options: XQuery.CompileOptions) => {
  const key = [
    spec,
    query,
    Record.toEntries(options.namespaces ?? {}).join(" "),
    (options.variables ?? []).join(" "),
    options.baseUri ?? "",
    String(options.xpath1Compatibility ?? false),
    Record.toEntries(options.decimalFormats ?? {})
      .map(([name, properties]) => `${name}=${Record.toEntries(properties).join(",")}`)
      .join(" "),
  ].join("\u0000");
  return Option.getOrElse(HashMap.get(compiledQueries, key), () => {
    const compiled =
      spec === "XQ31" ? XQuery.compile(query, options) : XQuery.XPath.compile(query, options);
    compiledQueries = HashMap.set(compiledQueries, key, compiled);
    return compiled;
  });
};

/** The library's own evaluator, as an engine: compile (XQuery or XPath), then evaluate with the request's context. */
export const xqueryEngine: Engine = {
  evaluate: (request) => {
    const options: XQuery.CompileOptions = {
      namespaces: Record.fromEntries(
        request.namespaces.map((namespace) => [namespace.prefix, namespace.uri] as const),
      ),
      variables: request.variables.map((variable) => clarkOf(request, variable.name)),
      ...maybe("baseUri", Option.getOrUndefined(request.baseUri)),
      xpath1Compatibility: request.xpath1Compatibility,
      decimalFormats: Record.fromEntries(
        request.decimalFormats.map((decimalFormat) => [
          Option.match(decimalFormat.name, {
            onNone: () => "",
            onSome: (node) => `{${node.namespace}}${node.local}`,
          }),
          decimalFormat.properties,
        ]),
      ),
    };
    const compiled = compileCached(request.spec, request.query, options);
    const collation = Option.filter(
      request.defaultCollation,
      (character) => character !== "http://www.w3.org/2005/xpath-functions/collation/codepoint",
    );
    if (Option.isSome(collation)) return failed(`the default collation ${collation.value}`);
    return Effect.fromResult(compiled).pipe(
      Effect.flatMap((query) =>
        XQuery.evaluate(query, {
          ...maybe("context", Option.getOrUndefined(request.contextItem)),
          variables: Record.fromEntries(
            request.variables.map(
              (variable) => [clarkOf(request, variable.name), variable.value] as const,
            ),
          ),
          dtd: "internal",
        }),
      ),
      Effect.provideService(XQuery.Resolver, resolverOf(request)),
      Effect.catchIf(isNotImplementedCode, (error) => failed(error.description)),
    );
  },
  serialize: () => Effect.fail(new NotImplemented({ what: "serialization" })),
};

// -----------------------------------------------------------------------------
// Running a test
// -----------------------------------------------------------------------------

/** What evaluating a test's query came to. */
export type Outcome = Data.TaggedEnum<{
  /** The query returned a sequence. */
  Value: { readonly sequence: XQuery.Sequence };
  /** The query raised an XQuery error. */
  Raised: { readonly error: XQuery.XQueryError };
  /** The test couldn't be run: the engine can't, or the environment couldn't be built. */
  Broken: { readonly reason: string };
}>;

export const Outcome = Data.taggedEnum<Outcome>();

const outcomeOf = (exit: Result.Result<XQuery.Sequence, EngineError>): Outcome =>
  Result.match(exit, {
    onSuccess: (sequence) => Outcome.Value({ sequence }),
    onFailure: (error) =>
      isXQueryError(error)
        ? Outcome.Raised({ error })
        : Outcome.Broken({ reason: `not implemented: ${error.what}` }),
  });

/** Pre-parsed source documents, by file URL. */
export type Documents = HashMap.HashMap<string, Result.Result<Xml.XmlDocument, string>>;

/** Every source file the given tests' environments use. */
const sourceFiles = (tests: ReadonlyArray<TestCase>): ReadonlyArray<string> =>
  Array.dedupe(
    tests.flatMap((test) =>
      Result.match(test.environment, {
        onFailure: () => [],
        onSuccess: (environment) =>
          [
            ...environment.sources,
            ...environment.collections.flatMap((collection) => collection.sources),
          ].map((source) => source.file.href),
      }),
    ),
  );

/** Parse every source document the tests use, once. A document that isn't well-formed is kept as its error. */
export const loadDocuments = (tests: ReadonlyArray<TestCase>) =>
  Effect.forEach(
    sourceFiles(tests),
    (href) =>
      readXml(new URL(href)).pipe(
        Effect.result,
        Effect.map((value) => [href, Result.mapError(value, (entry) => entry.message)] as const),
      ),
    { concurrency: 8 },
  ).pipe(Effect.map((entries): Documents => HashMap.fromIterable(entries)));

const failed = (reason: string) => Effect.fail(new NotImplemented({ what: reason }));

/** The document node a source stands for (fresh for each test, so node identity is per test). */
const documentNode = (documents: Documents, source: Source, uri: Option.Option<string>) =>
  Option.match(HashMap.get(documents, source.file.href), {
    onNone: () => Result.fail(`${source.file.href} was not loaded`),
    onSome: (parsed) =>
      Result.map(parsed, (doc) =>
        XQuery.XdmNode.fromDocument(doc, {
          documentUri: Option.getOrElse(uri, () => source.file.href),
        }),
      ),
  });

/** A source document, the URI it is known by and its document node (or why there is none). */
type Loaded = readonly [Source, Option.Option<string>, Result.Result<XQuery.XdmNode, string>];

/** Build the request for a test's query: its environment's documents, variables and context. */
const buildRequest = Effect.fnUntraced(function* (
  engine: Engine,
  spec: Spec,
  test: TestCase,
  environment: Environment,
  documents: Documents,
) {
  const queryBase = test.base.href;
  const baseUri = Option.getOrElse(environment.staticBaseUri, () => Option.some(queryBase));
  const resolve = (uri: string) =>
    URL.parse(
      uri,
      Option.getOrElse(baseUri, () => queryBase),
    )?.href ?? uri;
  const query =
    test.query._tag === "Inline" ? test.query.text : yield* Fixtures.readText(test.query.file, "");
  const nodes = yield* Effect.forEach(
    environment.sources,
    (source): Effect.Effect<Loaded, NotImplemented> => {
      const uri = Option.map(source.uri, resolve);
      return Result.match(documentNode(documents, source, uri), {
        onFailure: (reason) =>
          // Only a document the query itself needs must parse; one for `fn:doc` may be broken on purpose.
          Option.isSome(source.role)
            ? failed(`source ${source.file.href}: ${reason}`)
            : Effect.succeed<Loaded>([source, uri, Result.fail(reason)]),
        onSuccess: (node) => Effect.succeed<Loaded>([source, uri, Result.succeed(node)]),
      });
    },
    { concurrency: 1 },
  );
  const documentsByUri = HashMap.fromIterable(
    nodes.flatMap(([source, uri, node]) => [
      [source.file.href, node] as const,
      ...Option.toArray(Option.map(uri, (url) => [url, node] as const)),
    ]),
  );
  const contextDocument = Array.findFirst(nodes, ([source]) => Option.contains(source.role, "."));
  const roleVariables = nodes.flatMap(([source, , node]) =>
    Option.match(
      Option.filter(source.role, (raw) => raw.startsWith("$")),
      {
        onNone: () => [],
        onSome: (role) =>
          Result.isSuccess(node)
            ? [
                {
                  name: role.slice(1),
                  value: [node.success],
                  declared: spec === "XQ31",
                  type: Option.none(),
                } satisfies Variable,
              ]
            : [],
      },
    ),
  );
  const collections = yield* Effect.forEach(
    environment.collections,
    (collection) =>
      Effect.forEach(
        collection.sources,
        (source) =>
          Result.match(documentNode(documents, source, Option.map(source.uri, resolve)), {
            onFailure: (reason) => failed(`collection source ${source.file.href}: ${reason}`),
            onSuccess: (node) => Effect.succeed<XQuery.Item>(node),
          }),
        { concurrency: 1 },
      ).pipe(
        Effect.map(
          (items) => [collection.uri === "" ? "" : resolve(collection.uri), items] as const,
        ),
      ),
    { concurrency: 1 },
  );
  const resources = yield* Effect.forEach(
    environment.resources,
    (resource) =>
      Fixtures.readBytes(resource.file, "").pipe(
        Effect.map(
          (bytes) =>
            [
              resolve(resource.uri),
              { bytes, mediaType: resource.mediaType, encoding: resource.encoding },
            ] as const,
        ),
      ),
    { concurrency: 1 },
  );
  const modules = yield* Effect.forEach(
    test.modules,
    (module) =>
      Fixtures.readText(module.file, "").pipe(
        Effect.map((text) => ({ uri: module.uri, location: module.file.href, text })),
      ),
    { concurrency: 1 },
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const suiteFile = (uri: string): Effect.Effect<Uint8Array, XQuery.XQueryError> =>
    uri.startsWith(QT3.href)
      ? path.fromFileUrl(new URL(uri)).pipe(
          Effect.flatMap((file) => fs.readFile(file)),
          Effect.mapError(() => XQuery.xqueryError("FOUT1170", `${uri} is not available`)),
        )
      : missing("FOUT1170", uri);
  const base: Request = {
    spec,
    query,
    baseUri,
    suiteFile,
    namespaces: environment.namespaces,
    contextItem: Option.flatMap(contextDocument, ([, , node]) => Result.getSuccess(node)),
    variables: roleVariables,
    documents: documentsByUri,
    collections: HashMap.fromIterable(collections),
    resources: HashMap.fromIterable(resources),
    modules,
    decimalFormats: environment.decimalFormats,
    xpath1Compatibility: test.dependencies.some(
      (dependency) =>
        dependency.type === "feature" &&
        dependency.value === "xpath-1.0-compatibility" &&
        dependency.satisfied,
    ),
    defaultCollation: Option.map(
      Array.findFirst(environment.collations, (collation) => collation.isDefault),
      (current) => current.uri,
    ),
  };
  // Parameters and the context item are XPath expressions, evaluated by the engine in this context.
  const evaluateIn = (expr: string) =>
    engine.evaluate({ ...base, spec: "XP31", query: expr, contextItem: Option.none() });
  const valueOf = (param: Param): Effect.Effect<XQuery.Sequence, EngineError> =>
    Option.match(param.source, {
      onSome: (src) =>
        Option.match(HashMap.get(documentsByUri, resolve(src)), {
          onNone: () => failed(`param ${param.name}: no source ${src}`),
          onSome: (node) =>
            Result.match(node, {
              onFailure: (reason) => failed(`param ${param.name}: ${reason}`),
              onSuccess: (xdmNode) => Effect.succeed<XQuery.Sequence>([xdmNode]),
            }),
        }),
      onNone: () =>
        Option.match(param.select, {
          onNone: () => Effect.succeed<XQuery.Sequence>([]),
          onSome: evaluateIn,
        }),
    });
  const params = yield* Effect.forEach(
    environment.params,
    (param) =>
      valueOf(param).pipe(
        Effect.map((value): Variable => ({
          name: param.name,
          value,
          declared: param.declared,
          type: param.as,
        })),
      ),
    { concurrency: 1 },
  );
  const contextItem = yield* Option.match(environment.contextItem, {
    onNone: () => Effect.succeed(base.contextItem),
    onSome: (select) => evaluateIn(select).pipe(Effect.map((items) => Array.head(items))),
  });

  const request: Request = { ...base, contextItem, variables: [...roleVariables, ...params] };
  return request;
});

/** One test's verdict: `None` when it passed, otherwise why it failed. */
export interface Verdict {
  readonly spec: Spec;
  readonly set: string;
  readonly name: string;
  readonly failure: Option.Option<string>;
}

/** Run a test against an engine and check its result. */
export const runTest = Effect.fnUntraced(function* (
  engine: Engine,
  spec: Spec,
  test: TestCase,
  documents: Documents,
) {
  const verdict = (failure: Option.Option<string>): Verdict => ({
    spec,
    set: test.set,
    name: test.name,
    failure,
  });
  if (Result.isFailure(test.environment)) return verdict(Option.some(test.environment.failure));
  const built = yield* Effect.result(
    buildRequest(engine, spec, test, test.environment.success, documents),
  );
  if (Result.isFailure(built)) {
    const error = built.failure;
    return verdict(
      Option.some(
        Schema.is(NotImplemented)(error)
          ? `environment: not implemented: ${error.what}`
          : `environment: ${error.message}`,
      ),
    );
  }
  const request = built.success;
  const outcome = outcomeOf(yield* Effect.result(engine.evaluate(request)));

  return verdict(yield* check(test.result, outcome, { engine, request }));
});

// -----------------------------------------------------------------------------
// Checking assertions
// -----------------------------------------------------------------------------

/** What assertions that need XPath evaluate in: the engine and the test's request. */
export interface CheckContext {
  readonly engine: Engine;
  readonly request: Request;
}

const pass = Effect.succeedNone;
const fail = (reason: string) => Effect.succeedSome(reason);

const ERR = "http://www.w3.org/2005/xqt-errors";

/** Whether an error has the code an `error` assertion names: `*`, an `err:` local name or an EQName `Q{uri}local`. */
export const codeMatches = (expected: string, code: QNameLike): boolean => {
  if (expected === "*") return true;
  const eqname = /^Q\{(.*)\}(.+)$/.exec(expected);
  if (eqname !== null)
    return (
      Option.getOrElse(code.namespace, () => "") === (eqname[1] ?? "") && code.local === eqname[2]
    );
  const local = expected.includes(":") ? expected.slice(expected.indexOf(":") + 1) : expected;
  return Option.contains(code.namespace, ERR) && code.local === local;
};

interface QNameLike {
  readonly namespace: Option.Option<string>;
  readonly local: string;
}

/** `fn:codepoints-to-string(13)`, a carriage return no end-of-line handling can reach. */
const CR = "Q{http://www.w3.org/2005/xpath-functions}codepoints-to-string(13)";

/** A comment (not nested, which no assertion needs) or a string literal, as XPath delimits them. */
const commentOrLiteral = /\(:[\s\S]*?:\)|"(?:[^"]|"")*"|'(?:[^']|'')*'/g;

/**
 * An assertion's XPath with each carriage return in a string literal spelt
 * as a call, so the engine's end-of-line handling leaves it be.
 *
 * The catalog is XML, so its literal CRs and CRLFs are already line feeds:
 * a CR left in an assertion was written as a character reference (`&#xD;`)
 * and means U+000D. XPath has no character references, so the literal is
 * split around it: `"a&#xD;b"` reads `("a" || CR || "b")`. A CR outside a
 * literal is whitespace and stays as it is.
 */
const keepCarriageReturns = (xpath: string): string =>
  xpath.includes("\r")
    ? xpath.replace(commentOrLiteral, (token) => {
        const quote = token.charAt(0);
        return quote === "(" || !token.includes("\r")
          ? token
          : `(${token.replaceAll("\r", `${quote} || ${CR} || ${quote}`)})`;
      })
    : xpath;

/**
 * Evaluate an assertion's XPath with the result bound to `$result`; a result
 * of one item is the context item too, as the suite's assertions on paths
 * (`/result/impl = "hello"`) expect.
 */
const evaluateWith = (
  context: CheckContext,
  query: string,
  bindings: ReadonlyArray<readonly [string, XQuery.Sequence]>,
) =>
  context.engine.evaluate({
    ...context.request,
    spec: "XP31",
    query: keepCarriageReturns(query),
    contextItem: Option.flatMap(
      Array.findFirst(bindings, ([name]) => name === "result"),
      ([, value]) => (value.length === 1 ? Array.head(value) : Option.none()),
    ),
    variables: [
      ...context.request.variables,
      ...bindings.map(([name, value]): Variable => ({
        name,
        value,
        declared: false,
        type: Option.none(),
      })),
    ],
  });

const describe = (error: EngineError): string =>
  isXQueryError(error) ? error.message : `not implemented: ${error.what}`;

/** An assertion XPath that must come out true. */
const holds = (
  context: CheckContext,
  query: string,
  bindings: ReadonlyArray<readonly [string, XQuery.Sequence]>,
  what: string,
) =>
  evaluateWith(context, query, bindings).pipe(
    Effect.map((value) =>
      Result.match(XQuery.effectiveBooleanValue(value), {
        onFailure: (error) => Option.some(`${what}: ${error.message}`),
        onSuccess: (ok) => (ok ? Option.none() : Option.some(`${what} is false`)),
      }),
    ),
    Effect.catch((engineError: EngineError) => fail(`${what}: ${describe(engineError)}`)),
  );

/** The result's items' string values joined by spaces, as `assert-string-value` compares them. */
const stringOf = (sequence: XQuery.Sequence): Result.Result<string, string> =>
  Result.mapError(Result.all(sequence.map(XQuery.stringValue)), (error) => error.message).pipe(
    Result.map((parts) => parts.join(" ")),
  );

const normalizeSpace = (text: string): string => text.replace(/[ \t\r\n]+/g, " ").trim();

// ---- assert-xml: comparing a result's nodes with expected XML ---------------

/** A canonical rendering of DOM nodes: names by namespace URI, attributes sorted, adjacent text merged. */
const isTextLike = (node: Xml.XmlNode): node is Xml.XmlText | Xml.XmlCData =>
  Predicate.isTagged(node, "XmlText") || Predicate.isTagged(node, "XmlCData");

/** Adjacent text and CDATA as one text node. */
const mergeText = (nodes: ReadonlyArray<Xml.XmlNode>): ReadonlyArray<Xml.XmlNode> =>
  nodes.reduce<Array<Xml.XmlNode>>((out, node) => {
    const last = out.at(-1);
    if (!isTextLike(node)) out.push(node);
    else if (last !== undefined && isTextLike(last))
      out[out.length - 1] = Xml.text(last.data + node.data);
    else out.push(Xml.text(node.data));
    return out;
  }, []);

const isNamespaceDeclaration = (xmlAttribute: Xml.XmlAttribute): boolean =>
  Option.contains(xmlAttribute.name.prefix, "xmlns") ||
  (Option.isNone(xmlAttribute.name.prefix) && xmlAttribute.name.local === "xmlns");

/** A canonical rendering of DOM nodes: names by namespace URI, attributes sorted, adjacent text merged. */
const canonicalNodes = (nodes: ReadonlyArray<Xml.XmlNode>, prefixes: boolean): string => {
  const name = (query: {
    readonly prefix: Option.Option<string>;
    readonly namespace: Option.Option<string>;
    readonly local: string;
  }) =>
    `${prefixes && Option.isSome(query.prefix) ? `${query.prefix.value}=` : ""}{${Option.getOrElse(query.namespace, () => "")}}${query.local}`;
  // Recursive: expected results are small.
  return mergeText(nodes)
    .map((node) =>
      Match.valueTags(node, {
        XmlText: (xmlText) => escapeText(xmlText.data),
        XmlCData: (xmlCData) => escapeText(xmlCData.data),
        XmlComment: (xmlComment) => `<!--${xmlComment.data}-->`,
        XmlProcessingInstruction: (pi) => `<?${pi.target} ${pi.data}?>`,
        XmlElement: (xmlElement) => {
          const attributes = Array.sort(
            xmlElement.attributes
              .filter((xmlAttribute) => !isNamespaceDeclaration(xmlAttribute))
              .map(
                (xmlAttribute) => `${name(xmlAttribute.name)}="${escapeText(xmlAttribute.value)}"`,
              ),
            Order.String,
          );
          return `<${name(xmlElement.name)}${attributes.map((left) => ` ${left}`).join("")}>${canonicalNodes(xmlElement.children, prefixes)}</>`;
        },
      }),
    )
    .join("");
};

const escapeText = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

const isComment = Schema.is(Xml.XmlComment);
const isProcessingInstruction = Schema.is(Xml.XmlProcessingInstruction);

/** The DOM nodes an XDM node stands for as XML content: a document stands for its children. */
const domOf = (node: XQuery.XdmNode): Result.Result<ReadonlyArray<Xml.XmlNode>, string> => {
  const dom = node.dom;
  if (node.kind === "document")
    return Result.map(Result.all(node.children.map(domOf)), Array.flatten);
  if (node.kind === "text") return Result.succeed([Xml.text(node.stringValue)]);
  if (isComment(dom) || isProcessingInstruction(dom)) return Result.succeed([dom]);
  return Option.match(node.element, {
    onNone: () => Result.fail(`a ${node.kind} node cannot be serialized as XML content`),
    onSome: (element) => Result.succeed([element]),
  });
};

/** The DOM nodes a result stands for, as serializing it would write them: atomic values as text, separated by spaces. */
const resultNodes = (
  sequence: XQuery.Sequence,
): Result.Result<ReadonlyArray<Xml.XmlNode>, string> =>
  Result.all(
    sequence.map((item, index): Result.Result<ReadonlyArray<Xml.XmlNode>, string> => {
      if (XQuery.isNode(item)) return domOf(item);
      const previous = sequence[index - 1];
      return Result.match(XQuery.stringValue(item), {
        onFailure: (error) => Result.fail(error.message),
        onSuccess: (text) =>
          Result.succeed([
            Xml.text(previous !== undefined && XQuery.isAtomic(previous) ? ` ${text}` : text),
          ]),
      });
    }),
  ).pipe(Result.map(Array.flatten));

/** Parse expected XML content (a fragment: any number of nodes, an XML declaration dropped). */
const expectedNodes = (xml: string) =>
  Xml.parse(`<qt3-expected>${xml.replace(/^﻿?<\?xml[^?]*\?>/, "").trim()}</qt3-expected>`).pipe(
    Effect.map((doc) => doc.root.children),
  );

const assertXml = (sequence: XQuery.Sequence, expected: string, ignorePrefixes: boolean) =>
  Result.match(resultNodes(sequence), {
    onFailure: fail,
    onSuccess: (got) =>
      expectedNodes(expected).pipe(
        Effect.flatMap((want) => {
          const firstCanonicalNodesText = canonicalNodes(got, !ignorePrefixes);
          const secondCanonicalNodesText = canonicalNodes(want, !ignorePrefixes);
          return firstCanonicalNodesText === secondCanonicalNodesText
            ? pass
            : fail(
                `assert-xml: got ${firstCanonicalNodesText}, expected ${secondCanonicalNodesText}`,
              );
        }),
        Effect.catch((saxError) =>
          fail(`assert-xml: the expected XML does not parse: ${saxError.message}`),
        ),
      ),
  });

// ---- assert-permutation ------------------------------------------------------

type Unmatched = Option.Option<ReadonlyArray<XQuery.Item>>;

/** Whether two items are `deep-equal`, as the engine says. */
const deepEqual = (context: CheckContext, firstItem: XQuery.Item, secondItem: XQuery.Item) =>
  evaluateWith(context, "deep-equal($a, $b)", [
    ["a", [firstItem]],
    ["b", [secondItem]],
  ]).pipe(
    Effect.map((sequence) => Result.getOrElse(XQuery.effectiveBooleanValue(sequence), () => false)),
  );

/** Remove from `left` an item deep-equal to `want`; `None` once some expected item has no match. */
const matchOne = (context: CheckContext, left: Unmatched, want: XQuery.Item) =>
  Option.match(left, {
    onNone: () => Effect.succeed<Unmatched>(Option.none()),
    onSome: (items) =>
      Effect.findFirst(items, (item) => deepEqual(context, want, item)).pipe(
        Effect.map((found): Unmatched =>
          Option.map(found, (item) => Array.remove(items, items.indexOf(item))),
        ),
      ),
  });

const permutation = (context: CheckContext, sequence: XQuery.Sequence, expr: string) =>
  evaluateWith(context, expr, []).pipe(
    Effect.flatMap((expected) =>
      expected.length === sequence.length
        ? Effect.reduce(
            expected,
            (): Unmatched => Option.some(sequence),
            (left, want) => matchOne(context, left, want),
          ).pipe(
            Effect.flatMap((left) =>
              Option.isSome(left) ? pass : fail("assert-permutation: not a permutation"),
            ),
          )
        : fail(`assert-permutation: ${sequence.length} items, expected ${expected.length}`),
    ),
    Effect.catch((engineError: EngineError) =>
      fail(`assert-permutation: ${describe(engineError)}`),
    ),
  );

// ---- serialization -----------------------------------------------------------

const serialized = (
  context: CheckContext,
  sequence: XQuery.Sequence,
  then: (s: string) => Effect.Effect<Option.Option<string>>,
) =>
  context.engine.serialize(context.request, sequence).pipe(
    Effect.flatMap(then),
    Effect.catch((engineError: EngineError) => fail(`serialization: ${describe(engineError)}`)),
  );

/** A string as an XPath string literal. */
const literal = (text: string): string => `"${text.replace(/"/g, '""')}"`;

/** Check an assertion against an outcome: `None` when it holds, otherwise why not. */
export const check = (
  assertion: Assertion,
  outcome: Outcome,
  context: CheckContext,
): Effect.Effect<Option.Option<string>> => {
  if (Outcome.$is("Broken")(outcome)) return fail(outcome.reason);
  return Assertion.$match(assertion, {
    AnyOf: ({ of }) =>
      Effect.forEach(of, (value) => check(value, outcome, context), { concurrency: 1 }).pipe(
        Effect.map((results) =>
          results.some(Option.isNone)
            ? Option.none()
            : Option.some(`any-of: ${results.map(Option.getOrElse(() => "")).join("; ")}`),
        ),
      ),
    AllOf: ({ of }) =>
      Effect.forEach(of, (value) => check(value, outcome, context), { concurrency: 1 }).pipe(
        Effect.map((results) =>
          Option.map(
            Array.findFirst(results, Option.isSome),
            (some) => `all-of: ${Option.getOrElse(some, () => "")}`,
          ),
        ),
      ),
    Not: ({ of }) =>
      check(of, outcome, context).pipe(
        Effect.map((option) =>
          Option.isSome(option) ? Option.none() : Option.some("not: the assertion holds"),
        ),
      ),
    Error: ({ code }) =>
      Outcome.$is("Raised")(outcome)
        ? codeMatches(code, outcome.error.code)
          ? pass
          : fail(
              `expected error ${code}, got ${outcome.error.code.qualified}: ${outcome.error.description}`,
            )
        : fail(`expected error ${code}, got a result`),
    AssertSerializationError: ({ code }) =>
      Outcome.$is("Raised")(outcome)
        ? codeMatches(code, outcome.error.code)
          ? pass
          : fail(`expected serialization error ${code}, got ${outcome.error.code.qualified}`)
        : Outcome.$is("Value")(outcome)
          ? context.engine.serialize(context.request, outcome.sequence).pipe(
              Effect.map(() => Option.some(`expected serialization error ${code}, serialized`)),
              Effect.catchTags({
                XQueryError: (error) =>
                  codeMatches(code, error.code)
                    ? pass
                    : fail(`expected serialization error ${code}, got ${error.message}`),
                NotImplemented: (notImplemented) =>
                  fail(`serialization: not implemented: ${notImplemented.what}`),
              }),
            )
          : fail("no result"),
    Unknown: ({ element }) => fail(`unknown assertion <${element}>`),
    ...valueAssertions(outcome, context),
  });
};

/** A check for each assertion about a returned sequence. */
interface ValueAssertions {
  readonly AssertCount: (a: Extract<Assertion, { _tag: "AssertCount" }>) => Check;
  readonly AssertBoolean: (a: Extract<Assertion, { _tag: "AssertBoolean" }>) => Check;
  readonly AssertStringValue: (a: Extract<Assertion, { _tag: "AssertStringValue" }>) => Check;
  readonly AssertXml: (a: Extract<Assertion, { _tag: "AssertXml" }>) => Check;
  readonly Assert: (a: Extract<Assertion, { _tag: "Assert" }>) => Check;
  readonly AssertEq: (a: Extract<Assertion, { _tag: "AssertEq" }>) => Check;
  readonly AssertDeepEq: (a: Extract<Assertion, { _tag: "AssertDeepEq" }>) => Check;
  readonly AssertType: (a: Extract<Assertion, { _tag: "AssertType" }>) => Check;
  readonly AssertPermutation: (a: Extract<Assertion, { _tag: "AssertPermutation" }>) => Check;
  readonly AssertSerialization: (a: Extract<Assertion, { _tag: "AssertSerialization" }>) => Check;
  readonly SerializationMatches: (a: Extract<Assertion, { _tag: "SerializationMatches" }>) => Check;
}

type Check = Effect.Effect<Option.Option<string>>;

/** Whether a result is the single `xs:boolean` `want`. */
const singleBoolean = (sequence: XQuery.Sequence, want: boolean) => {
  const [only] = sequence;
  return sequence.length === 1 && only !== undefined && XQuery.isAtomic(only) && only.value === want
    ? pass
    : fail(`expected ${want}, got ${describeSequence(sequence)}`);
};

/** `$result` bound to a result. */
const result = (sequence: XQuery.Sequence) => [["result", sequence]] as const;

/** The assertions about a returned sequence: each fails when the query raised an error instead. */
const valueAssertions = (outcome: Outcome, context: CheckContext): ValueAssertions => {
  const onValue =
    <A>(transform: (sequence: XQuery.Sequence, a: A) => Effect.Effect<Option.Option<string>>) =>
    (value: A) =>
      Outcome.$is("Value")(outcome)
        ? transform(outcome.sequence, value)
        : Outcome.$is("Raised")(outcome)
          ? fail(`expected a result, got ${outcome.error.message}`)
          : fail("no result");

  return {
    AssertCount: onValue((sequence, { count }) =>
      sequence.length === count ? pass : fail(`expected ${count} items, got ${sequence.length}`),
    ),
    AssertBoolean: onValue((sequence, { expected }) => singleBoolean(sequence, expected)),
    AssertStringValue: onValue((sequence, { expected, normalizeSpace: normalize }) =>
      Result.match(stringOf(sequence), {
        onFailure: (reason) => fail(`assert-string-value: ${reason}`),
        onSuccess: (got) => {
          const [left, right] = normalize
            ? [normalizeSpace(got), normalizeSpace(expected)]
            : [got, expected];
          return left === right
            ? pass
            : fail(`expected string value ${show(right)}, got ${show(left)}`);
        },
      }),
    ),
    AssertXml: onValue((sequence, { expected, ignorePrefixes }) =>
      assertXml(sequence, expected, ignorePrefixes),
    ),
    Assert: onValue((sequence, { expr }) =>
      holds(context, expr, result(sequence), `assert ${expr.trim()}`),
    ),
    AssertEq: onValue((sequence, { expr }) =>
      holds(
        context,
        `let $expected := (${expr}) return ($result eq $expected) or ($result ne $result and $expected ne $expected)`,
        result(sequence),
        `assert-eq ${expr.trim()}`,
      ),
    ),
    AssertDeepEq: onValue((sequence, { expr }) =>
      holds(
        context,
        `deep-equal($result, (${expr}))`,
        result(sequence),
        `assert-deep-eq ${expr.trim()}`,
      ),
    ),
    AssertType: onValue((sequence, { type }) =>
      holds(context, `$result instance of ${type}`, result(sequence), `assert-type ${type.trim()}`),
    ),
    AssertPermutation: onValue((sequence, { expr }) => permutation(context, sequence, expr)),
    AssertSerialization: onValue((sequence, { expected }) =>
      serialized(context, sequence, (got) =>
        got === expected ? pass : fail(`serialized ${show(got)}, expected ${show(expected)}`),
      ),
    ),
    SerializationMatches: onValue((sequence, { regex, flags }) =>
      serialized(context, sequence, (got) =>
        holds(
          context,
          `matches($serialized, ${literal(regex)}, ${literal(flags)})`,
          [["serialized", [XQuery.AtomicValue.string(got)]]],
          `serialization-matches ${regex}`,
        ),
      ),
    ),
  };
};

/** A string as a JSON literal, for failure messages. */
const show = /*#__PURE__*/ Schema.encodeSync(Schema.fromJsonString(Schema.String));

/** A short description of a sequence for failure messages. */
const describeSequence = (sequence: XQuery.Sequence): string =>
  `(${sequence
    .slice(0, 5)
    .map((item) =>
      XQuery.isAtomic(item)
        ? `${XQuery.atomicString(item)} as xs:${item.type.name}`
        : XQuery.isNode(item)
          ? `${item.kind} node`
          : item._tag,
    )
    .join(", ")}${sequence.length > 5 ? ", …" : ""})`;
