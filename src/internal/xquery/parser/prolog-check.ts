/**
 * The prolog's half of static analysis: folding the declarations into the
 * static context, with the errors a prolog can have on its own (duplicate
 * setters and declarations, reserved namespaces and prefixes, library
 * module rules, decimal formats, options), then checking the initializers,
 * function bodies and query body against that context.
 *
 * Scoping follows XQuery 3.1 §4.16 and §4.18: a variable's initializer sees
 * the variables declared before it; function bodies and the query body see
 * every variable in the prolog, and every declared function.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import type {
  Annotation,
  Decl as DeclT,
  EQName,
  Expr,
  Module as ModuleT,
  VersionDecl,
} from "./ast.ts";
import { Decl, Module } from "./ast.ts";
import type { Errors, ExpandedName, Scope } from "./analyze.ts";
import {
  annotationErrors,
  annotationName,
  bind,
  absoluteCollation,
  collationErrors,
  isVisibility,
  expr,
  itemType,
  keyOf,
  nameErrors,
  none,
  optionalExpr,
  optionalType,
  params,
  reservedNamespaces,
  resolveName,
  scopeOf,
  show,
} from "./analyze.ts";
import { hasScheme, isReference, resolveReference } from "../../uri.ts";
import type { Arity } from "./builtins.ts";
import { Namespaces } from "./builtins.ts";
import {
  normalizeUri,
  type ModuleExports,
  type StaticContext,
  type StaticOptions,
} from "./context.ts";
import { initialContext } from "./context.ts";
import type { StaticError } from "./errors.ts";
import { staticError } from "./errors.ts";

/** The namespace of unprefixed option names (XQuery 3.1 §4.19). */
const queryOptions = "http://www.w3.org/2012/xquery";

/** The serialization parameters an `output:` option may set in a prolog (XQuery 3.1 §2.2.4). */
const serializationParameters: ReadonlyArray<string> = [
  "allow-duplicate-names",
  "byte-order-mark",
  "cdata-section-elements",
  "doctype-public",
  "doctype-system",
  "encoding",
  "escape-uri-attributes",
  "html-version",
  "include-content-type",
  "indent",
  "item-separator",
  "json-node-output-method",
  "media-type",
  "method",
  "normalization-form",
  "omit-xml-declaration",
  "standalone",
  "suppress-indentation",
  "undeclare-prefixes",
  "version",
  "parameter-document",
];

/** The decimal-format properties that are single characters, and their defaults. */
const pictureCharacters: ReadonlyArray<readonly [string, string]> = [
  ["decimal-separator", "."],
  ["grouping-separator", ","],
  ["percent", "%"],
  ["per-mille", "‰"],
  ["zero-digit", "0"],
  ["digit", "#"],
  ["pattern-separator", ";"],
  ["exponent-separator", "e"],
];

/** What folding the prolog's declarations builds. */
interface Fold {
  /** The library modules imports find, by target namespace. */
  readonly imports: HashMap.HashMap<string, ModuleExports>;
  /** Whether the host gave module sources: an import with none is then `XQST0059`. */
  readonly strictImports: boolean;
  readonly errors: Errors;
  readonly context: StaticContext;
  /** Keys of what has been declared once already: setters, prefixes, names. */
  readonly seen: HashSet.HashSet<string>;
  /** The prolog's variables, in order, with their resolved names. */
  readonly variables: ReadonlyArray<readonly [ExpandedName, DeclT]>;
}

const fail = (code: string, description: string, offset: number): Errors => [
  staticError(code, description, offset),
];

const resolved = (scope: Scope, name: EQName, kind: "function" | "variable" | "other") =>
  Result.getOrUndefined(resolveName(scope, name, kind));

/** Record `key` as seen, or report `code` if it was. */
const once = (fold: Fold, key: string, code: string, what: string, offset: number): Fold =>
  HashSet.has(fold.seen, key)
    ? {
        ...fold,
        errors: [...fold.errors, ...fail(code, `${what} is declared more than once`, offset)],
      }
    : { ...fold, seen: HashSet.add(fold.seen, key) };

const withErrors = (fold: Fold, errors: Errors): Fold => ({
  ...fold,
  errors: [...fold.errors, ...errors],
});

const withContext = (fold: Fold, transform: (c: StaticContext) => StaticContext): Fold => ({
  ...fold,
  context: transform(fold.context),
});

/** `XQST0070`: `xml` and `xmlns` can't be declared, and their URIs can't be bound to other prefixes. */
const prefixErrors = (prefix: string, uri: string, offset: number): Errors =>
  prefix === "xml" || prefix === "xmlns"
    ? fail("XQST0070", `the prefix "${prefix}" can't be declared`, offset)
    : uri === Namespaces.xml || uri === Namespaces.xmlns
      ? fail("XQST0070", `"${uri}" can't be bound to a prefix`, offset)
      : none;

/** Bind a prefix declared in the prolog (`XQST0033` if the prolog binds it twice). */
const declarePrefix = (fold: Fold, prefix: string, uri: string, offset: number): Fold => {
  const checked = withErrors(fold, prefixErrors(prefix, uri, offset));
  return withContext(
    once(checked, `prefix:${prefix}`, "XQST0033", `the prefix "${prefix}"`, offset),
    (staticContext) => ({
      ...staticContext,
      namespaces:
        uri === ""
          ? HashMap.remove(staticContext.namespaces, prefix)
          : HashMap.set(staticContext.namespaces, prefix, uri),
    }),
  );
};

/** The key a library module's own prefix binding is seen under. */
const ownPrefix = (prefix: string, uri: string): string =>
  `own-prefix:${prefix}=${normalizeUri(uri)}`;

/** Record a library module's `module namespace prefix = uri`, which an import of `uri` as `prefix` repeats. */
const markOwnPrefix = (fold: Fold, prefix: string, uri: string): Fold => ({
  ...fold,
  seen: HashSet.add(fold.seen, ownPrefix(prefix, uri)),
});

const opaque = (fold: Fold, uri: string): Fold =>
  withContext(fold, (staticContext) => ({
    ...staticContext,
    opaqueNamespaces: HashSet.add(staticContext.opaqueNamespaces, uri),
  }));

const isDigit = (cp: number): boolean => /^\p{Nd}$/u.test(String.fromCodePoint(cp));

/**
 * Whether `c` is a digit with the value zero. Unicode's decimal digits come
 * in runs of ten starting at zero, so a digit is a zero when the character
 * before it is not a digit, except in the run of mathematical digits.
 */
const isZeroDigit = (character: string): boolean => {
  const cp = character.codePointAt(0) ?? 0;
  return (
    isDigit(cp) &&
    (!isDigit(cp - 1) || (cp >= 0x1d7ce && cp <= 0x1d7ff && (cp - 0x1d7ce) % 10 === 0))
  );
};

/** `XQST0097` / `XQST0098` / `XQST0114`: a decimal format's properties. */
const decimalFormatErrors = (
  properties: ReadonlyArray<readonly [string, string]>,
  offset: number,
): Errors => {
  const names = properties.map(([key]) => key);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined)
    return fail("XQST0114", `the property ${repeated} is given twice`, offset);
  const values = HashMap.fromIterable(properties);
  const bad = properties.find(
    ([key, value]) =>
      key !== "infinity" &&
      key !== "NaN" &&
      (globalThis.Array.from(value).length !== 1 || (key === "zero-digit" && !isZeroDigit(value))),
  );
  if (bad !== undefined)
    return fail("XQST0097", `"${bad[1]}" is not a valid value of ${bad[0]}`, offset);
  const pictures = pictureCharacters.map(([key, text]) =>
    Option.getOrElse(HashMap.get(values, key), () => text),
  );
  const zero = pictures[4]?.codePointAt(0) ?? 0x30;
  const digits = Array.makeBy(10, (index) => String.fromCodePoint(zero + index));
  const all = [...pictures.filter((_, index) => index !== 4), ...digits];
  return all.some((character, index) => all.indexOf(character) !== index)
    ? fail("XQST0098", "the picture characters of a decimal format must be distinct", offset)
    : none;
};

const versionErrors = (version: Option.Option<VersionDecl>): Errors =>
  Option.match(version, {
    onNone: () => none,
    onSome: (versionDecl) => [
      ...Option.match(versionDecl.version, {
        onNone: () => none,
        onSome: (name) =>
          Array.contains(["1.0", "3.0", "3.1"], name)
            ? none
            : fail("XQST0031", `XQuery version "${name}" is not supported`, versionDecl.offset),
      }),
      ...Option.match(versionDecl.encoding, {
        onNone: () => none,
        onSome: (entry) =>
          /^[A-Za-z][A-Za-z0-9._-]*$/.test(entry)
            ? none
            : fail("XQST0087", `"${entry}" is not a valid encoding name`, versionDecl.offset),
      }),
    ],
  });

/** `%public` / `%private`: at most one, once (`XQST0106` on functions, `XQST0116` on variables). */
const visibilityErrors = (
  scope: Scope,
  annotations: ReadonlyArray<Annotation>,
  code: string,
): Errors => {
  const visibility = annotations.filter((annotation) =>
    Option.exists(Result.getSuccess(annotationName(scope, annotation)), isVisibility),
  );
  return Option.match(Array.get(visibility, 1), {
    onNone: () => none,
    onSome: (annotation) =>
      fail(code, "%public and %private may be given only once", annotation.name.offset),
  });
};

const libraryErrors = (
  library: Option.Option<string>,
  expandedName: ExpandedName,
  name: EQName,
): Errors =>
  Option.exists(library, (uri) => uri !== expandedName.uri)
    ? fail("XQST0048", `${show(name)} is not in the library module's namespace`, name.offset)
    : none;

const functionDecl = (
  fold: Fold,
  data: Extract<DeclT, { readonly _tag: "Function" }>,
  library: Option.Option<string>,
): Fold => {
  const scope = scopeOf(fold.context);
  const expandedName = resolved(scope, data.name, "function");
  const checks = withErrors(fold, [
    ...nameErrors(scope, data.name, "function"),
    ...annotationErrors(scope, data.annotations),
    ...visibilityErrors(scope, data.annotations, "XQST0106"),
    ...params(scope, data.params),
    ...optionalType(scope, data.returnType),
  ]);
  if (expandedName === undefined) return checks;
  const arity = data.params.length;
  const reserved =
    expandedName.uri === ""
      ? fail("XQST0060", `the function ${show(data.name)} is not in a namespace`, data.name.offset)
      : Array.contains(reservedNamespaces, expandedName.uri)
        ? fail(
            "XQST0045",
            `the function ${show(data.name)} is in a reserved namespace`,
            data.name.offset,
          )
        : libraryErrors(library, expandedName, data.name);
  return withContext(
    once(
      withErrors(checks, reserved),
      `function:${keyOf(expandedName)}#${arity}`,
      "XQST0034",
      `the function ${show(data.name)}#${arity}`,
      data.offset,
    ),
    (staticContext) => ({
      ...staticContext,
      functions: HashMap.set(staticContext.functions, keyOf(expandedName), [
        ...Option.getOrElse(
          HashMap.get(staticContext.functions, keyOf(expandedName)),
          (): ReadonlyArray<Arity> => [],
        ),
        { min: arity, max: arity },
      ]),
    }),
  );
};

const variableDecl = (
  fold: Fold,
  variable: Extract<DeclT, { readonly _tag: "Variable" }>,
  library: Option.Option<string>,
): Fold => {
  const scope = scopeOf(fold.context);
  const expandedName = resolved(scope, variable.name, "variable");
  const checks = withErrors(fold, [
    ...nameErrors(scope, variable.name, "variable"),
    ...annotationErrors(scope, variable.annotations),
    ...visibilityErrors(scope, variable.annotations, "XQST0116"),
    ...optionalType(scope, variable.type),
  ]);
  if (expandedName === undefined) return checks;
  const declared = once(
    withErrors(checks, libraryErrors(library, expandedName, variable.name)),
    `variable:${keyOf(expandedName)}`,
    "XQST0049",
    `the variable $${show(variable.name)}`,
    variable.offset,
  );
  return { ...declared, variables: [...declared.variables, [expandedName, variable] as const] };
};

const optionDecl = (
  fold: Fold,
  option: Extract<DeclT, { readonly _tag: "Option" }>,
  library: Option.Option<string>,
): Fold => {
  const scope = scopeOf(fold.context);
  const expandedName =
    Option.isNone(option.name.prefix) && Option.isNone(option.name.uri)
      ? { uri: queryOptions, local: option.name.local }
      : resolved(scope, option.name, "other");
  if (expandedName === undefined) return withErrors(fold, nameErrors(scope, option.name, "other"));
  const output = expandedName.uri === Namespaces.output;
  const errors = !output
    ? none
    : Option.isSome(library)
      ? fail("XQST0108", "a library module can't declare serialization options", option.offset)
      : Array.contains(serializationParameters, expandedName.local)
        ? none
        : fail(
            "XQST0109",
            `output:${expandedName.local} is not a serialization parameter`,
            option.offset,
          );
  const checked = withErrors(fold, errors);
  return withContext(
    output
      ? once(
          checked,
          `option:${keyOf(expandedName)}`,
          "XQST0110",
          `the option ${show(option.name)}`,
          option.offset,
        )
      : checked,
    (staticContext) => ({
      ...staticContext,
      options: HashMap.set(staticContext.options, keyOf(expandedName), option.value),
    }),
  );
};

const decimalFormatDecl = (
  fold: Fold,
  decimalFormat: Extract<DeclT, { readonly _tag: "DecimalFormat" }>,
): Fold => {
  const scope = scopeOf(fold.context);
  const name = Option.match(decimalFormat.name, {
    onNone: () => "",
    onSome: (eqName) =>
      Option.match(Option.fromNullishOr(resolved(scope, eqName, "other")), {
        onNone: () => show(eqName),
        onSome: keyOf,
      }),
  });
  const key = `decimal-format:${name}`;
  const declared = withContext(fold, (staticContext) => ({
    ...staticContext,
    decimalFormats: HashMap.set(
      staticContext.decimalFormats,
      name,
      Record.fromEntries(decimalFormat.properties),
    ),
  }));
  return once(
    withErrors(declared, [
      ...Option.match(decimalFormat.name, {
        onNone: () => none,
        onSome: (eqName) => nameErrors(scope, eqName, "other"),
      }),
      ...decimalFormatErrors(decimalFormat.properties, decimalFormat.offset),
    ]),
    key,
    "XQST0111",
    "the decimal format",
    decimalFormat.offset,
  );
};

/** `XQST0046`: a URI literal must be a valid `xs:anyURI` (here: no malformed `%` escape). */
const uriErrors = (uris: ReadonlyArray<string>, offset: number): Errors =>
  uris.some((url) => /%(?![0-9A-Fa-f]{2})/.test(url))
    ? fail("XQST0046", "a URI literal has a malformed percent-escape", offset)
    : none;

const importDecl = (
  fold: Fold,
  kind: "schema" | "module",
  prefix: Option.Option<string>,
  uri: string,
  at: ReadonlyArray<string>,
  offset: number,
): Fold => {
  const empty = uriErrors([uri, ...at], offset);
  const missing =
    uri === ""
      ? kind === "module"
        ? fail("XQST0088", "a module import needs a target namespace", offset)
        : Option.isSome(prefix)
          ? fail("XQST0057", "a schema import with a prefix needs a target namespace", offset)
          : none
      : none;
  const imported = once(
    withErrors(fold, [...empty, ...missing]),
    `${kind}:${uri}`,
    kind === "module" ? "XQST0047" : "XQST0058",
    `the ${kind} import of "${uri}"`,
    offset,
  );
  const bound = Option.match(prefix, {
    onNone: () => imported,
    onSome: (path) =>
      // A library module importing its own namespace under its own prefix
      // binds nothing new (modules may import themselves since XQuery 3.0).
      kind === "module" && HashSet.has(fold.seen, ownPrefix(path, uri))
        ? imported
        : declarePrefix(imported, path, kind === "module" ? normalizeUri(uri) : uri, offset),
  });
  if (
    kind === "schema" ||
    uri === "" ||
    HashSet.has(fold.context.opaqueNamespaces, normalizeUri(uri))
  )
    return opaque(bound, uri);
  return Option.match(HashMap.get(fold.imports, normalizeUri(uri)), {
    onNone: () =>
      fold.strictImports
        ? withErrors(
            bound,
            fail("XQST0059", `no module with the namespace "${uri}" is available`, offset),
          )
        : opaque(bound, normalizeUri(uri)),
    onSome: (exports) => importExports(bound, exports, offset),
  });
};

/** Bring an imported module's public functions and variables into scope (`XQST0034` / `XQST0049` on a clash). */
const importExports = (fold: Fold, exports: ModuleExports, offset: number): Fold => {
  const withFunctions = Array.reduce(exports.functions, fold, (acc, [key, arity]) =>
    withContext(
      once(acc, `function:${key}#${arity}`, "XQST0034", `the function ${key}#${arity}`, offset),
      (staticContext) => ({
        ...staticContext,
        functions: HashMap.set(staticContext.functions, key, [
          ...Option.getOrElse(
            HashMap.get(staticContext.functions, key),
            (): ReadonlyArray<Arity> => [],
          ),
          { min: arity, max: arity },
        ]),
      }),
    ),
  );
  return Array.reduce(exports.variables, withFunctions, (acc, key) =>
    withContext(
      once(acc, `variable:${key}`, "XQST0049", `the variable $${key}`, offset),
      (staticContext) => ({
        ...staticContext,
        variables: HashSet.add(staticContext.variables, key),
      }),
    ),
  );
};

/** Whether a declaration's annotations make it `%private`. */
const isPrivate = (scope: Scope, annotations: ReadonlyArray<Annotation>): boolean =>
  annotations.some((annotation) =>
    Option.exists(
      Result.getSuccess(annotationName(scope, annotation)),
      (expandedName) => isVisibility(expandedName) && expandedName.local === "private",
    ),
  );

/** What a library module exports: its declared functions and variables but the `%private` ones. */
export const exportsOf = (module: ModuleT, context: StaticContext): ModuleExports => {
  const scope = scopeOf(context);
  const decls = Module.$match(module, {
    Main: (main) => main.prolog,
    Library: (library) => library.prolog,
  });
  const functions = decls.flatMap((decl): ReadonlyArray<readonly [string, number]> => {
    if (!Decl.$is("Function")(decl) || isPrivate(scope, decl.annotations)) return [];
    const expandedName = resolved(scope, decl.name, "function");
    return expandedName === undefined ? [] : [[keyOf(expandedName), decl.params.length]];
  });
  const variables = decls.flatMap((decl): ReadonlyArray<string> => {
    if (!Decl.$is("Variable")(decl) || isPrivate(scope, decl.annotations)) return [];
    const expandedName = resolved(scope, decl.name, "variable");
    return expandedName === undefined ? [] : [keyOf(expandedName)];
  });
  return { functions, variables };
};

/** One setter: record it, or report it declared twice. */
const setter = (
  fold: Fold,
  key: string,
  code: string,
  what: string,
  offset: number,
  transform: (c: StaticContext) => StaticContext,
): Fold => withContext(once(fold, key, code, what, offset), transform);

const declaration =
  (library: Option.Option<string>) =>
  (fold: Fold, data: DeclT): Fold =>
    Decl.$match(data, {
      DefaultNamespace: ({ kind, uri, offset }) =>
        setter(
          withErrors(
            fold,
            uri === Namespaces.xml || uri === Namespaces.xmlns
              ? fail("XQST0070", `"${uri}" can't be a default namespace`, offset)
              : none,
          ),
          `default-${kind}`,
          "XQST0066",
          `the default ${kind} namespace`,
          offset,
          (staticContext) =>
            kind === "element"
              ? { ...staticContext, defaultElementNamespace: uri }
              : { ...staticContext, defaultFunctionNamespace: uri },
        ),
      BoundarySpace: ({ preserve, offset }) =>
        setter(fold, "boundary-space", "XQST0068", "boundary-space", offset, (staticContext) => ({
          ...staticContext,
          boundarySpace: preserve ? "preserve" : "strip",
        })),
      DefaultCollation: ({ uri, offset }) =>
        setter(
          withErrors(fold, collationErrors(scopeOf(fold.context), uri, "XQST0038", offset)),
          "collation",
          "XQST0038",
          "the default collation",
          offset,
          (staticContext) => ({
            ...staticContext,
            // A relative URI resolves against the base URI declared so far.
            defaultCollation: Option.getOrElse(
              absoluteCollation(scopeOf(fold.context), uri),
              () => uri,
            ),
          }),
        ),
      BaseURI: ({ uri, offset }) => {
        // The literal is an xs:anyURI: whitespace collapsed. A relative one is resolved against
        // the base URI the host gave; with none, the static base URI could not be absolute.
        const written = normalizeUri(uri);
        const absoluteBase = Option.match(fold.context.baseUri, {
          onNone: () => (hasScheme(written) ? Option.some(written) : Option.none()),
          onSome: (base) =>
            hasScheme(written) ? Option.some(written) : resolveReference(written, base),
        });
        return setter(
          withErrors(
            fold,
            Option.isSome(absoluteBase) || !isReference(written)
              ? none
              : fail("XPST0001", `the base URI "${written}" is not absolute`, offset),
          ),
          "base-uri",
          "XQST0032",
          "the base URI",
          offset,
          (staticContext) => ({
            ...staticContext,
            baseUri: Option.some(Option.getOrElse(absoluteBase, () => written)),
          }),
        );
      },
      Construction: ({ preserve, offset }) =>
        setter(fold, "construction", "XQST0067", "construction", offset, (staticContext) => ({
          ...staticContext,
          construction: preserve ? "preserve" : "strip",
        })),
      OrderingMode: ({ ordered, offset }) =>
        setter(fold, "ordering", "XQST0065", "the ordering mode", offset, (staticContext) => ({
          ...staticContext,
          ordering: ordered ? "ordered" : "unordered",
        })),
      EmptyOrder: ({ greatest, offset }) =>
        setter(
          fold,
          "empty-order",
          "XQST0069",
          "the default order for empty sequences",
          offset,
          (staticContext) => ({
            ...staticContext,
            emptyOrder: greatest ? "greatest" : "least",
          }),
        ),
      CopyNamespaces: ({ preserve, inherit, offset }) =>
        setter(fold, "copy-namespaces", "XQST0055", "copy-namespaces", offset, (staticContext) => ({
          ...staticContext,
          copyNamespaces: { preserve, inherit },
        })),
      DecimalFormat: (df) => decimalFormatDecl(fold, df),
      Namespace: ({ prefix, uri, offset }) => declarePrefix(fold, prefix, uri, offset),
      SchemaImport: ({ prefix, defaultElement, uri, at, offset }) =>
        withContext(importDecl(fold, "schema", prefix, uri, at, offset), (staticContext) =>
          defaultElement ? { ...staticContext, defaultElementNamespace: uri } : staticContext,
        ),
      ModuleImport: ({ prefix, uri, at, offset }) =>
        importDecl(fold, "module", prefix, uri, at, offset),
      ContextItem: ({ type, value, offset }) =>
        setter(
          withErrors(fold, [
            // A library module can't give the context item a value (XQuery 3.1 §4.10).
            ...(Option.isSome(library) && Option.isSome(value)
              ? fail("XQST0113", "a library module can't give the context item a value", offset)
              : none),
            ...Option.match(type, {
              onNone: () => none,
              onSome: (target) => itemType(scopeOf(fold.context), target),
            }),
          ]),
          "context-item",
          "XQST0099",
          "the context item",
          offset,
          (staticContext) => ({ ...staticContext, contextItemType: type }),
        ),
      Variable: (variable) => variableDecl(fold, variable, library),
      Function: (node) => functionDecl(fold, node, library),
      Option: (option) => optionDecl(fold, option, library),
    });

/** Every variable of the prolog is in scope everywhere but in its own initializer (XQuery 3.1 §4.16). */
const bodies = (fold: Fold, decls: ReadonlyArray<DeclT>): Errors => {
  const full = scopeOf(fold.context);
  const initializers = fold.variables.flatMap(([expandedName, data]) =>
    Decl.$is("Variable")(data)
      ? optionalExpr(
          { ...full, variables: HashSet.remove(full.variables, keyOf(expandedName)) },
          data.value,
        )
      : none,
  );
  const parametersOf = (ps: ReadonlyArray<{ readonly name: EQName }>) =>
    ps.flatMap((part) =>
      Option.toArray(Option.fromNullishOr(resolved(full, part.name, "variable"))),
    );
  const others = decls.flatMap((decl): Errors =>
    Decl.$is("Function")(decl)
      ? optionalExpr(bind(full, parametersOf(decl.params)), decl.body)
      : Decl.$is("ContextItem")(decl)
        ? optionalExpr(full, decl.value)
        : none,
  );
  return [...initializers, ...others];
};

/** The result of static analysis: the module, and the static context its body is compiled in. */
export interface Analyzed {
  readonly module: ModuleT;
  readonly context: StaticContext;
}

const first = (errors: Errors): Option.Option<StaticError> => Array.head(errors);

/** Analyse an XQuery module: build its static context and report its first static error. */
export const analyzeModule = (
  module: ModuleT,
  options?: StaticOptions,
  imports: HashMap.HashMap<string, ModuleExports> = HashMap.empty(),
): Result.Result<Analyzed, StaticError> => {
  const base = initialContext(true, options);
  const start: Fold = {
    imports,
    strictImports: options?.modules !== undefined,
    errors: none,
    context: base,
    seen: HashSet.empty(),
    variables: [],
  };
  const library = Module.$match(module, {
    Main: () => Option.none<string>(),
    Library: (node) => Option.some(node.uri),
  });
  const header = Module.$match(module, {
    Main: (main) => ({ ...start, errors: versionErrors(main.version) }),
    Library: (node) =>
      withErrors(
        markOwnPrefix(
          declarePrefix(
            { ...start, errors: versionErrors(node.version) },
            node.prefix,
            node.uri,
            node.offset,
          ),
          node.prefix,
          node.uri,
        ),
        node.uri === ""
          ? fail("XQST0088", "a library module needs a target namespace", node.offset)
          : none,
      ),
  });
  const decls = Module.$match(module, {
    Main: (main) => main.prolog,
    Library: (node) => node.prolog,
  });
  const folded = Array.reduce(decls, header, declaration(library));
  const context: StaticContext = {
    ...folded.context,
    variables: Array.reduce(folded.variables, folded.context.variables, (vs, [expandedName]) =>
      HashSet.add(vs, keyOf(expandedName)),
    ),
  };
  const done = { ...folded, context };
  const errors = [
    ...done.errors,
    ...bodies(done, decls),
    ...Module.$match(module, {
      Main: (main) => expr(scopeOf(context), main.body),
      Library: () => none,
    }),
  ];
  return Option.match(first(errors), {
    onNone: () => Result.succeed({ module, context }),
    onSome: Result.fail,
  });
};

/** Analyse an XPath expression against the host's static context. */
export const analyzeExpression = (
  entry: Expr,
  options?: StaticOptions,
): Result.Result<StaticContext, StaticError> => {
  const context = initialContext(false, options);
  return Option.match(first(expr(scopeOf(context), entry)), {
    onNone: () => Result.succeed(context),
    onSome: Result.fail,
  });
};
