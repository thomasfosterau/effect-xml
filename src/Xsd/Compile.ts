/**
 * Compiling XML Schema documents into a {@link Model}.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { read, type SchemaDocument } from "../internal/xsd/reader.ts";
import type { XmlElement } from "../Xml/Node.ts";
import { parse } from "../Xml/Xml.ts";
import { XsdSchemaError } from "./Error.ts";
import { XS, type Model } from "./Model.ts";
import { maybe } from "../internal/optional.ts";

/** How many schema documents `compile` loads at once. */
const loadConcurrency = 8;

/**
 * Where {@link compile} finds the documents a schema includes and imports.
 *
 * A `schemaLocation` is resolved against the location of the document that
 * names it (as a URL when that location is one, otherwise as a `/`-separated
 * path), then looked up in `documents`, and only then passed to `resolve`,
 * or, without one, to the {@link SchemaResolver} service when it is provided.
 * Each document is read once, however often it is referred to. An `import`
 * without a `schemaLocation` loads nothing: its namespace's components must
 * come from another document.
 *
 * @since 0.1.0
 * @category options
 */
export interface CompileOptions<E = never, R = never> {
  /** The location of the schema being compiled, which relative locations are resolved against. */
  readonly location?: string;
  /** Schema documents known up front, by location. */
  readonly documents?: Readonly<Record<string, string>>;
  /** Fetch a schema document by its resolved location (in place of a {@link SchemaResolver}). */
  readonly resolve?: (location: string) => Effect.Effect<string, E, R>;
}

/**
 * The service {@link compile} fetches the schema documents a schema includes
 * and imports through, when they are not in its `documents` and it is given
 * no `resolve` function: provide it once for every schema a program
 * compiles.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Xsd } from "@thomasfosterau/effect-xml"
 *
 * const schema = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
 *   <xs:include schemaLocation="types.xsd"/>
 * </xs:schema>`
 * const types = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
 *   <xs:element name="greeting" type="xs:string"/>
 * </xs:schema>`
 *
 * const model = Xsd.compile(schema).pipe(
 *   Effect.provide(Xsd.SchemaResolver.layerStatic({ "types.xsd": types })),
 *   Effect.runSync,
 * )
 * console.log(Object.keys(model.elements)) // ["greeting"]
 * ```
 *
 * @since 0.5.0
 * @category compiling
 */
export class SchemaResolver extends Context.Service<
  SchemaResolver,
  {
    /** Fetch a schema document by its resolved location. */
    readonly resolve: (location: string) => Effect.Effect<string, XsdSchemaError>;
  }
>()("@thomasfosterau/effect-xml/Xsd/SchemaResolver") {
  /**
   * A resolver that fetches each document with `resolve`.
   *
   * @since 0.5.0
   */
  static layer(
    resolve: (location: string) => Effect.Effect<string, XsdSchemaError>,
  ): Layer.Layer<SchemaResolver> {
    return Layer.succeed(SchemaResolver, { resolve });
  }

  /**
   * A resolver that serves documents from memory, by resolved location, and
   * fails for any other.
   *
   * @since 0.5.0
   */
  static layerStatic(documents: Readonly<Record<string, string>>): Layer.Layer<SchemaResolver> {
    return SchemaResolver.layer((location) =>
      Effect.fromOption(Option.fromUndefinedOr(documents[location])).pipe(
        Effect.mapError(() => notGiven(location)),
      ),
    );
  }
}

/** The failure for a document neither `documents` nor a resolver has. */
const notGiven = (location: string): XsdSchemaError =>
  new XsdSchemaError({
    reason: `the schema document ${location} was not given (pass it in \`documents\`, a \`resolve\` function or a \`SchemaResolver\`)`,
    location: Option.none(),
  });

const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Collapse `.` and `..` segments of a `/`-separated path. */
const normalizePath = (path: string): string =>
  Arr.reduce(path.split("/"), Arr.empty<string>(), (out, segment, i) =>
    segment === "." && i > 0
      ? out
      : segment === ".." && Arr.isReadonlyArrayNonEmpty(out) && out.at(-1) !== ".."
        ? out.slice(0, -1)
        : [...out, segment],
  ).join("/");

/**
 * Resolve a `schemaLocation` against the location of the document that names
 * it. Against a URL that can't be a base (`urn:a`, say), or with a reference
 * no URL can be made of, it fails.
 */
const resolveLocation = (
  base: Option.Option<string>,
  relative: string,
): Result.Result<string, XsdSchemaError> =>
  Option.match(base, {
    onNone: () => Result.succeed(relative),
    onSome: (from) => {
      if (scheme.test(relative)) return Result.succeed(relative);
      if (scheme.test(from))
        return URL.canParse(relative, from)
          ? Result.succeed(new URL(relative, from).href)
          : Result.fail(
              new XsdSchemaError({
                reason: `the schemaLocation "${relative}" can't be resolved against ${from}`,
                location: base,
              }),
            );
      if (relative.startsWith("/")) return Result.succeed(normalizePath(relative));
      return Result.succeed(normalizePath(from.slice(0, from.lastIndexOf("/") + 1) + relative));
    },
  });

interface Pending {
  readonly location: Option.Option<string>;
  readonly text: Option.Option<string>;
  readonly chameleon?: string;
}

const ownNamespace = (root: XmlElement): string =>
  Option.getOrElse(root.attributeNS(Option.none(), "targetNamespace"), () => "");

/** Whether an element is an `xs:include` or `xs:import`. */
const isReference = (el: XmlElement): boolean =>
  Option.contains(el.name.namespace, XS) &&
  (el.name.local === "include" || el.name.local === "import");

/** The documents a schema document includes and imports. */
const referencesOf = (
  doc: SchemaDocument,
): Result.Result<ReadonlyArray<Pending>, XsdSchemaError> => {
  const own = ownNamespace(doc.root);
  const tns = own === "" ? (doc.chameleon ?? "") : own;
  const located = Arr.getSomes(
    Arr.map(Arr.filter(doc.root.elements, isReference), (el) =>
      Option.map(el.attributeNS(Option.none(), "schemaLocation"), (location) =>
        Result.map(resolveLocation(doc.location, location.trim()), (resolved): Pending => ({
          location: Option.some(resolved),
          text: Option.none(),
          ...maybe("chameleon", el.name.local === "include" && tns !== "" ? tns : undefined),
        })),
      ),
    ),
  );
  return Result.all(located);
};

/**
 * Compile an XML Schema (XSD 1.0) into a {@link Model}, loading the documents
 * it includes and imports.
 *
 * Supported: element and attribute declarations (global and local, with
 * `form`, defaults, fixed values, `nillable` and `abstract`), simple types
 * (restriction with every facet, lists and unions), complex types (simple and
 * complex content, extension and restriction, `mixed`), `sequence` /
 * `choice` / `all` with any occurrence bounds, named model and attribute
 * groups, element and attribute wildcards, substitution groups, `block`,
 * `xsi:type`, `xsi:nil`, and identity constraints. `xs:redefine` and the
 * XSD 1.1 additions (`override`, assertions, type alternatives, open
 * content) fail with an {@link XsdSchemaError}. Schema-for-schemas checks such
 * as Unique Particle Attribution and the derivation-by-restriction rules are
 * not enforced (the first matching particle wins). See the guide at
 * https://github.com/thomasfosterau/effect-xml/blob/trunk/docs/xsd.md.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Xsd } from "@thomasfosterau/effect-xml"
 *
 * const schema = `
 *   <xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
 *     <xs:element name="greeting" type="xs:string"/>
 *   </xs:schema>`
 *
 * const model = Effect.runSync(Xsd.compile(schema))
 * console.log(Object.keys(model.elements)) // ["greeting"]
 * ```
 *
 * @since 0.1.0
 * @category compiling
 */
export const compile = <E = never, R = never>(
  schema: string,
  options?: CompileOptions<E, R>,
): Effect.Effect<Model, XsdSchemaError | E, R> => {
  const documents = options?.documents ?? {};
  const retrieve = (location: string): Effect.Effect<string, XsdSchemaError | E, R> => {
    const known = documents[location];
    if (known !== undefined) return Effect.succeed(known);
    const resolve = options?.resolve;
    if (resolve !== undefined) return resolve(location);
    return Effect.flatMap(
      Effect.serviceOption(SchemaResolver),
      Option.match({
        onSome: (resolver) => resolver.resolve(location),
        onNone: () => Effect.fail(notGiven(location)),
      }),
    );
  };
  const load = (pending: Pending): Effect.Effect<SchemaDocument, XsdSchemaError | E, R> =>
    Effect.flatMap(
      Option.match(pending.text, {
        onSome: Effect.succeed,
        onNone: () => retrieve(Option.getOrElse(pending.location, () => "")),
      }),
      (text) =>
        parse(text).pipe(
          Effect.mapError(
            (e) => new XsdSchemaError({ reason: e.message, location: pending.location }),
          ),
          Effect.map((doc) => ({
            location: pending.location,
            root: doc.root,
            ...maybe("chameleon", pending.chameleon),
          })),
        ),
    );
  const keyOf = (p: Pending) =>
    `${Option.getOrElse(p.location, () => "")}\u0000${p.chameleon ?? ""}`;
  /** A document and the documents it refers to, or why it can't be read. */
  const loadWithReferences = (pending: Pending) =>
    Effect.flatMap(load(pending), (doc) =>
      Effect.map(Effect.fromResult(referencesOf(doc)), (references) => ({ doc, references })),
    );
  // Level by level: the new documents a level refers to are loaded together
  // (up to `loadConcurrency` at once), and kept in the order a one-at-a-time
  // breadth-first walk would read them, so the model never depends on which
  // fetch finishes first. A failure is the first, in that order, of its level.
  const gather = (
    level: ReadonlyArray<Pending>,
    done: ReadonlyArray<SchemaDocument>,
    seen: HashSet.HashSet<string>,
  ): Effect.Effect<ReadonlyArray<SchemaDocument>, XsdSchemaError | E, R> => {
    const fresh = Arr.dedupeWith(
      Arr.filter(level, (p) => !HashSet.has(seen, keyOf(p))),
      (a: Pending, b: Pending) => keyOf(a) === keyOf(b),
    );
    const nowSeen = Arr.reduce(fresh, seen, (known, p) => HashSet.add(known, keyOf(p)));
    if (Arr.isReadonlyArrayEmpty(fresh)) return Effect.succeed(done);
    return Effect.forEach(fresh, (p) => Effect.result(loadWithReferences(p)), {
      concurrency: loadConcurrency,
    }).pipe(
      Effect.flatMap((results) => Effect.fromResult(Result.all(results))),
      Effect.flatMap((loaded) =>
        gather(
          loaded.flatMap((l) => l.references),
          [...done, ...loaded.map((l) => l.doc)],
          nowSeen,
        ),
      ),
    );
  };
  const entry: Pending = {
    location: Option.fromUndefinedOr(options?.location),
    text: Option.some(schema),
  };
  return Effect.flatMap(gather([entry], [], HashSet.empty()), (docs) =>
    Effect.fromResult(read(docs)),
  );
};
