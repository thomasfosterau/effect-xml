/**
 * Schema-driven XML binding: decode XML into the type of an Effect `Schema`,
 * and encode values of that type back into XML. Annotations on the schema say
 * where each field lives (an attribute, a child element, or the element's own
 * text); where there is no annotation, the binding infers one.
 *
 * The rules:
 *
 *   - A struct (or `Schema.Class`) is an element. Each field is a child element
 *     named after its key, unless it is annotated with {@link attribute},
 *     {@link element} or {@link text}.
 *   - A field whose type is a struct is a nested element; an array is the
 *     repeated elements (wrapped in one element with `wrapper`); a union of
 *     structs is a choice, picked by element name (see {@link named}).
 *   - Leaf values travel as strings, through `Schema.toCodecStringTree`: a
 *     `Schema.Finite`, `Schema.Boolean`, `Schema.FiniteFromString` or a branded
 *     or checked string decodes from text with its own transformations and
 *     checks, and validation failures are `SchemaError`s with the field path.
 *   - A field named `_tag` holding a literal (from `Schema.TaggedStruct` or
 *     `Schema.TaggedClass`) is not in the XML: decoding fills it in, encoding
 *     leaves it out. Annotate it to bind it like any other field.
 *   - An element's name is matched by its local name, and by its namespace too
 *     when the annotation gives one. Unannotated attributes are in no
 *     namespace. On encode, an element without a namespace of its own takes
 *     its parent's, and the `Writer` declares the namespaces used.
 *   - Elements, attributes and text the schema doesn't mention are ignored.
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { memoize } from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type { SaxError } from "../Error.ts";
import { Namespaces, QName } from "../Name.ts";
import { XmlAttribute, XmlCData, XmlElement, XmlText, type XmlNode } from "./Node.ts";
import { serialize, type SerializationError, type WriterOptions } from "./Writer.ts";
import { parse, type ParseOptions } from "./Xml.ts";
import { maybe, sameNamespace } from "../internal/optional.ts";

const isXmlText = Schema.is(XmlText);
const isXmlCData = Schema.is(XmlCData);

// -----------------------------------------------------------------------------
// Annotations
// -----------------------------------------------------------------------------

/**
 * The annotation key under which a field's {@link FieldBinding} is stored.
 *
 * @since 0.1.0
 * @category annotations
 */
export const FieldBindingId = "@thomasfosterau/effect-xml/Xml/Bind/field";

/**
 * The annotation key under which a type's {@link ElementName} is stored.
 *
 * @since 0.1.0
 * @category annotations
 */
export const ElementNameId = "@thomasfosterau/effect-xml/Xml/Bind/name";

/**
 * Where a field lives in its element: an attribute, a child element, or the element's own text.
 *
 * @since 0.1.0
 * @category annotations
 */
export interface FieldBinding {
  readonly node: "attribute" | "element" | "text";
  /** The XML name, if not the field's key. `xml:lang`-style names are in the `xml:` namespace. */
  readonly name?: string;
  /** The namespace URI (`Option.none()` for none). Left out, see the module docs. */
  readonly namespace?: Option.Option<string>;
  /** The prefix to write the name with (the `Writer` picks one if a namespaced attribute has none). */
  readonly prefix?: string;
  /** For elements: the name of one element wrapping the field's elements. */
  readonly wrapper?: string;
}

/**
 * The element name of a struct type: used when it is the document's root and to pick it out of a union.
 *
 * @since 0.1.0
 * @category annotations
 */
export interface ElementName {
  readonly name: string;
  /** The namespace URI (`Option.none()` for none). Left out, the name matches in any namespace. */
  readonly namespace?: Option.Option<string>;
  /** The prefix to write the name with (default: none, declaring a default namespace). */
  readonly prefix?: string;
}

/**
 * Options naming an attribute or element: a name, a namespace and a prefix.
 *
 * @since 0.1.0
 * @category annotations
 */
export interface NameOptions {
  readonly name?: string;
  /** The namespace URI (`Option.none()` for none). Left out, see the module docs. */
  readonly namespace?: Option.Option<string>;
  readonly prefix?: string;
}

/**
 * Options for {@link element}: a name, a namespace, a prefix and a wrapper element.
 *
 * @since 0.1.0
 * @category annotations
 */
export interface ElementOptions extends NameOptions {
  /** Wrap the field's elements in one element with this name (`<tags><tag/>…</tags>`). */
  readonly wrapper?: string;
}

const toOptions = (nameOrOptions?: string | ElementOptions): ElementOptions =>
  Predicate.isString(nameOrOptions) ? { name: nameOrOptions } : (nameOrOptions ?? {});

const fieldBinding = (node: FieldBinding["node"], options: ElementOptions): FieldBinding => ({
  node,
  ...maybe("name", options.name),
  ...maybe("namespace", options.namespace),
  ...maybe("prefix", options.prefix),
  ...maybe("wrapper", options.wrapper),
});

/**
 * The annotation records behind {@link attribute}, {@link element}, {@link text} and {@link named}, for the `annotations` argument of `Schema.Class` and friends.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * class Book extends Schema.Class<Book>("Book")(
 *   { title: Schema.String },
 *   Xml.Bind.annotations.named("book")
 * ) {}
 *
 * const book = Effect.runSync(Xml.Bind.decode(Book)(`<book><title>Dune</title></book>`))
 * console.log(book.title) // "Dune"
 * ```
 *
 * @since 0.1.0
 * @category annotations
 */
export const annotations = {
  /** Bind a field to an attribute (see {@link attribute}). */
  attribute: (nameOrOptions?: string | NameOptions) => ({
    [FieldBindingId]: fieldBinding("attribute", toOptions(nameOrOptions)),
  }),
  /** Bind a field to child elements (see {@link element}). */
  element: (nameOrOptions?: string | ElementOptions) => ({
    [FieldBindingId]: fieldBinding("element", toOptions(nameOrOptions)),
  }),
  /** Bind a field to the element's text (see {@link text}). */
  text: () => ({ [FieldBindingId]: fieldBinding("text", {}) }),
  /** Name a struct type's element (see {@link named}). */
  named: (nameOrOptions: string | (NameOptions & { readonly name: string })) => {
    const options = toOptions(nameOrOptions);
    const name: ElementName = {
      name: options.name ?? "",
      ...maybe("namespace", options.namespace),
      ...maybe("prefix", options.prefix),
    };
    return { [ElementNameId]: name };
  },
};

/**
 * Bind a field to an attribute of its element, named after the field's key unless named here. An array of leaves is a whitespace-separated list.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * const Item = Schema.Struct({
 *   sku: Schema.String.pipe(Xml.Bind.attribute()),
 *   quantity: Schema.FiniteFromString.pipe(Xml.Bind.attribute("qty")),
 *   name: Schema.String
 * }).pipe(Xml.Bind.named("item"))
 *
 * const item = Effect.runSync(
 *   Xml.Bind.decode(Item)(`<item sku="A-1" qty="3"><name>Widget</name></item>`)
 * )
 * console.log(item) // { sku: "A-1", quantity: 3, name: "Widget" }
 * ```
 *
 * @since 0.1.0
 * @category annotations
 */
export const attribute =
  (nameOrOptions?: string | NameOptions) =>
  <S extends Schema.Top>(self: S): S["Rebuild"] =>
    self.annotate(annotations.attribute(nameOrOptions));

/**
 * Bind a field to child elements: the default, so it is needed only to rename them, give them a namespace or wrap them.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * const Post = Schema.Struct({
 *   tags: Schema.Array(Schema.String).pipe(Xml.Bind.element({ name: "tag", wrapper: "tags" }))
 * }).pipe(Xml.Bind.named("post"))
 *
 * const post = Effect.runSync(
 *   Xml.Bind.decode(Post)(`<post><tags><tag>xml</tag><tag>effect</tag></tags></post>`)
 * )
 * console.log(post.tags) // ["xml", "effect"]
 * ```
 *
 * @since 0.1.0
 * @category annotations
 */
export const element =
  (nameOrOptions?: string | ElementOptions) =>
  <S extends Schema.Top>(self: S): S["Rebuild"] =>
    self.annotate(annotations.element(nameOrOptions));

/**
 * Bind a field to its element's own text: the text and CDATA directly inside it, not inside its child elements.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * const Price = Schema.Struct({
 *   currency: Schema.String.pipe(Xml.Bind.attribute()),
 *   amount: Schema.FiniteFromString.pipe(Xml.Bind.text())
 * }).pipe(Xml.Bind.named("price"))
 *
 * const price = Effect.runSync(Xml.Bind.decode(Price)(`<price currency="EUR">9.5</price>`))
 * console.log(price) // { currency: "EUR", amount: 9.5 }
 * ```
 *
 * @since 0.1.0
 * @category annotations
 */
export const text =
  () =>
  <S extends Schema.Top>(self: S): S["Rebuild"] =>
    self.annotate(annotations.text());

/**
 * Name a struct type's element. The name is checked on the document's root
 * and picks a member out of a union of structs; a field still names its own
 * element after its key. Without it, encoding names the element after the
 * schema's `identifier` (a `Schema.Class`'s name) or its `_tag`.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * const Circle = Schema.TaggedStruct("Circle", {
 *   r: Schema.FiniteFromString.pipe(Xml.Bind.attribute())
 * }).pipe(Xml.Bind.named("circle"))
 * const Square = Schema.TaggedStruct("Square", {
 *   side: Schema.FiniteFromString.pipe(Xml.Bind.attribute())
 * }).pipe(Xml.Bind.named("square"))
 * const Drawing = Schema.Struct({
 *   shapes: Schema.Array(Schema.Union([Circle, Square]))
 * }).pipe(Xml.Bind.named("drawing"))
 *
 * const drawing = Effect.runSync(
 *   Xml.Bind.decode(Drawing)(`<drawing><circle r="1"/><square side="2"/></drawing>`)
 * )
 * console.log(drawing.shapes) // [{ _tag: "Circle", r: 1 }, { _tag: "Square", side: 2 }]
 * ```
 *
 * @since 0.1.0
 * @category annotations
 */
export const named =
  (nameOrOptions: string | (NameOptions & { readonly name: string })) =>
  <S extends Schema.Top>(self: S): S["Rebuild"] =>
    self.annotate(annotations.named(nameOrOptions));

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

/**
 * XML that doesn't fit the schema's shape (a root element with the wrong name, an element no union member is named for), or a schema the binding can't map to XML.
 *
 * @since 0.1.0
 * @category errors
 */
export class XmlBindError extends Schema.TaggedError<
  XmlBindError,
  { readonly brand: unique symbol }
>()("XmlBindError", {
  /** The field keys and array indices leading to the problem. */
  path: Schema.Array(Schema.Union([Schema.String, Schema.Int])),
  reason: Schema.String,
}) {
  override get message(): string {
    const at = Array.isReadonlyArrayNonEmpty(this.path) ? ` at ${this.path.join(".")}` : "";
    return `Cannot bind XML${at}: ${this.reason}`;
  }
}

type Path = ReadonlyArray<string | number>;

const failAt = (path: Path, reason: string) => Result.fail(new XmlBindError({ path, reason }));

const under =
  (prefix: Path) =>
  (error: XmlBindError): XmlBindError =>
    new XmlBindError({ path: [...prefix, ...error.path], reason: error.reason });

// -----------------------------------------------------------------------------
// Compiling a schema into a plan
// -----------------------------------------------------------------------------

/**
 * How one value maps to XML. Plans are compiled from the encoded side of
 * `Schema.toCodecStringTree(schema)`, where every leaf is a string, so the XML
 * side only moves strings and the schema does every conversion.
 */
type Plan = Data.TaggedEnum<{
  /** A string: an attribute value, an element's text content. `literal` is a single string literal's value. */
  Leaf: { readonly literal: Option.Option<string> };
  Struct: { readonly struct: StructPlan };
  List: { readonly item: Plan };
  /** A union of structs, told apart by element name (decoding) or by encoded shape (encoding). */
  Choice: { readonly members: ReadonlyArray<Member> };
}>;
const Plan = Data.taggedEnum<Plan>();

interface StructPlan {
  /** The {@link named} annotation, if any. */
  readonly named: Option.Option<ElementName>;
  /** The name to write the element with when nothing else names it: {@link named}, the identifier, or the `_tag`. */
  readonly defaultName: Option.Option<string>;
  /** The fields, compiled on first use so recursive schemas compile lazily. */
  readonly fields: () => Result.Result<ReadonlyArray<FieldPlan>, XmlBindError>;
}

interface Member {
  readonly struct: StructPlan;
  /** Is an encoded value this member's? */
  readonly is: (u: Schema.StringTree) => boolean;
}

interface FieldPlan {
  readonly key: string;
  readonly node: FieldBinding["node"];
  readonly local: string;
  /** Left out: an element matches in any namespace, an attribute in none. */
  readonly namespace?: Option.Option<string>;
  readonly prefix: Option.Option<string>;
  readonly wrapper: Option.Option<string>;
  readonly plan: Plan;
  /** A `_tag` literal filled in on decode and left out on encode. */
  readonly implicit: Option.Option<string>;
}

/** A schema node with its encodings and suspensions followed, and the bindings found on the way. */
interface Resolved {
  readonly ast: SchemaAST.AST;
  readonly field: Option.Option<FieldBinding>;
  readonly named: Option.Option<ElementName>;
  readonly identifier: Option.Option<string>;
}

/** Is this annotation value a {@link FieldBinding}? */
const isFieldBinding = /*#__PURE__*/ Schema.is(
  Schema.Struct({
    node: Schema.Literals(["attribute", "element", "text"]),
    name: Schema.optionalKey(Schema.String),
    namespace: Schema.optionalKey(Schema.Option(Schema.String)),
    prefix: Schema.optionalKey(Schema.String),
    wrapper: Schema.optionalKey(Schema.String),
  }),
);

/** Is this annotation value an {@link ElementName}? */
const isElementName = /*#__PURE__*/ Schema.is(
  Schema.Struct({
    name: Schema.String,
    namespace: Schema.optionalKey(Schema.Option(Schema.String)),
    prefix: Schema.optionalKey(Schema.String),
  }),
);

/** The value of a binding annotation `key` on `ast`, if it is one `guard` accepts (only `annotations` writes them). */
const annotationAt = <A>(
  ast: SchemaAST.AST,
  key: string,
  guard: (u: unknown) => u is A,
): Option.Option<A> =>
  Option.liftPredicate(ast.context?.annotations?.[key] ?? SchemaAST.resolve(ast)?.[key], guard);

/**
 * Merge two field bindings member by member, the outer annotation winning. A
 * member left out is absent (never `undefined`), so a spread keeps the inner one.
 */
const mergeField = (
  outer: Option.Option<FieldBinding>,
  inner: Option.Option<FieldBinding>,
): Option.Option<FieldBinding> =>
  Option.isSome(outer) && Option.isSome(inner)
    ? Option.some({ ...inner.value, ...outer.value })
    : Option.orElse(outer, () => inner);

const unresolved: Omit<Resolved, "ast"> = {
  field: Option.none(),
  named: Option.none(),
  identifier: Option.none(),
};

const resolve = (ast: SchemaAST.AST, outer: Omit<Resolved, "ast"> = unresolved): Resolved => {
  const here = {
    field: mergeField(outer.field, annotationAt(ast, FieldBindingId, isFieldBinding)),
    named: Option.orElse(outer.named, () => annotationAt(ast, ElementNameId, isElementName)),
    identifier: Option.orElse(outer.identifier, () =>
      Option.fromUndefinedOr(SchemaAST.resolveIdentifier(ast)),
    ),
  };
  if (ast.encoding !== undefined) return resolve(Array.lastNonEmpty(ast.encoding).to, here);
  if (SchemaAST.isSuspend(ast)) return resolve(ast.thunk(), here);
  return { ...here, ast };
};

/** A compiled schema node: its plan and the field binding found on it. */
interface Compiled {
  readonly plan: Plan;
  readonly field: Option.Option<FieldBinding>;
}

const isAbsent = (ast: SchemaAST.AST): boolean => {
  const resolved = resolve(ast).ast;
  return SchemaAST.isUndefined(resolved) || SchemaAST.isVoid(resolved);
};

const isLeaf = (plan: Plan): boolean => Plan.$is("Leaf")(plan);

const tagLiteral = (ast: SchemaAST.Objects): Option.Option<string> =>
  Array.findFirst(ast.propertySignatures, (ps) => {
    if (ps.name !== "_tag") return Option.none();
    const resolved = resolve(ps.type).ast;
    return SchemaAST.isLiteral(resolved) && Predicate.isString(resolved.literal)
      ? Option.some(resolved.literal)
      : Option.none();
  });

const compile = memoize((ast: SchemaAST.AST): Result.Result<Compiled, XmlBindError> => {
  const resolved = resolve(ast);
  const node = resolved.ast;
  const done = (plan: Plan) => Result.succeed({ plan, field: resolved.field });
  if (SchemaAST.isUnion(node)) return compileUnion(node, resolved);
  if (SchemaAST.isLiteral(node))
    return done(
      Plan.Leaf({
        literal: Predicate.isString(node.literal) ? Option.some(node.literal) : Option.none(),
      }),
    );
  if (
    SchemaAST.isString(node) ||
    SchemaAST.isTemplateLiteral(node) ||
    SchemaAST.isEnum(node) ||
    SchemaAST.isUndefined(node) ||
    SchemaAST.isVoid(node)
  )
    return done(Plan.Leaf({ literal: Option.none() }));
  if (SchemaAST.isObjects(node)) {
    if (Array.isReadonlyArrayNonEmpty(node.indexSignatures))
      return failAt([], "records (index signatures) have no XML mapping");
    const struct: StructPlan = {
      named: resolved.named,
      defaultName: Option.map(resolved.named, (value) => value.name).pipe(
        Option.orElse(() => resolved.identifier),
        Option.orElse(() => tagLiteral(node)),
      ),
      fields: () => compileFields(node),
    };
    return done(Plan.Struct({ struct }));
  }
  if (SchemaAST.isArrays(node)) {
    const [item, ...more] = node.rest;
    if (
      Array.isReadonlyArrayNonEmpty(node.elements) ||
      item === undefined ||
      Array.isArrayNonEmpty(more)
    )
      return failAt([], "tuples have no XML mapping; use an array");
    return Result.flatMap(compile(item), (compiled) =>
      Plan.$is("List")(compiled.plan)
        ? failAt([], "an array of arrays has no XML mapping; wrap the inner array in a struct")
        : done(Plan.List({ item: compiled.plan })),
    );
  }
  return failAt([], `a ${node._tag} schema has no XML mapping`);
});

const compileUnion = (
  node: SchemaAST.Union,
  resolved: Resolved,
): Result.Result<Compiled, XmlBindError> => {
  const present = Array.filter(node.types, (type) => !isAbsent(type));
  const [only, ...others] = present;
  // `Schema.optional(X)` is `X | undefined`: X, with the union's bindings over its own.
  if (only !== undefined && !Array.isArrayNonEmpty(others))
    return Result.map(compile(only), (compiled) => ({
      plan: compiled.plan,
      field: mergeField(resolved.field, compiled.field),
    }));
  return Result.flatMap(
    Result.all(Array.map(present, compile)),
    (members): Result.Result<Compiled, XmlBindError> => {
      if (Array.every(members, (member) => isLeaf(member.plan)))
        return Result.succeed({
          plan: Plan.Leaf({ literal: Option.none() }),
          field: resolved.field,
        });
      const structs = Array.filterMap(Array.zip(present, members), ([ast, compiled]) =>
        Plan.$match(compiled.plan, {
          Struct: ({ struct }): Result.Result<Member, undefined> =>
            Result.succeed({ struct, is: Schema.is(Schema.make(SchemaAST.toEncoded(ast))) }),
          Leaf: () => Result.fail(undefined),
          List: () => Result.fail(undefined),
          Choice: () => Result.fail(undefined),
        }),
      );
      return structs.length === members.length
        ? Result.succeed({ plan: Plan.Choice({ members: structs }), field: resolved.field })
        : failAt([], "a union must be all structs (a choice of elements) or all leaves");
    },
  );
};

/** Split `prefix:local`; the `xml:` prefix brings its namespace. */
const splitName = (
  raw: string,
  { namespace, prefix }: Pick<FieldBinding, "namespace" | "prefix">,
): Result.Result<
  Omit<FieldPlan, "key" | "node" | "wrapper" | "plan" | "implicit">,
  XmlBindError
> => {
  const idx = raw.indexOf(":");
  if (idx < 0)
    return Result.succeed({
      local: raw,
      ...maybe("namespace", namespace),
      prefix: Option.fromUndefinedOr(prefix),
    });
  const written = raw.slice(0, idx);
  const local = raw.slice(idx + 1);
  if (written === "xml")
    return Result.succeed({
      local,
      namespace: namespace ?? Option.some(Namespaces.xml),
      prefix: Option.some(written),
    });
  return namespace === undefined
    ? failAt([], `the name "${raw}" has a prefix but no namespace`)
    : Result.succeed({ local, namespace, prefix: Option.some(prefix ?? written) });
};

const compileField = (ps: SchemaAST.PropertySignature): Result.Result<FieldPlan, XmlBindError> => {
  const key = ps.name;
  if (!Predicate.isString(key)) return failAt([], "symbol keys have no XML mapping");
  return Result.gen(function* () {
    const compiled = yield* compile(ps.type);
    const binding = Option.getOrElse(compiled.field, (): FieldBinding => ({ node: "element" }));
    const { node } = binding;
    const names = yield* splitName(binding.name ?? key, binding);
    const leaf = Plan.$is("Leaf")(compiled.plan) ? Option.some(compiled.plan) : Option.none();
    const implicit =
      key === "_tag" && Option.isNone(compiled.field)
        ? Option.flatMap(leaf, (left) => left.literal)
        : Option.none<string>();
    if (node === "text" && Option.isNone(leaf))
      return yield* failAt([], "only a leaf (a string, number, …) can be an element's text");
    if (
      node === "attribute" &&
      Option.isNone(leaf) &&
      !(Plan.$is("List")(compiled.plan) && isLeaf(compiled.plan.item))
    )
      return yield* failAt([], "only a leaf or an array of leaves can be an attribute");

    return {
      key,
      node,
      ...names,
      wrapper: Option.fromUndefinedOr(binding.wrapper),
      plan: compiled.plan,
      implicit,
    };
  }).pipe(Result.mapError(under([key])));
};

const compileFields = memoize(
  (ast: SchemaAST.Objects): Result.Result<ReadonlyArray<FieldPlan>, XmlBindError> =>
    Result.all(Array.map(ast.propertySignatures, compileField)),
);

/** The plan of a document's root: a struct, or a choice of structs. */
const compileRoot = (ast: SchemaAST.AST): Result.Result<Plan, XmlBindError> =>
  Result.flatMap(compile(ast), (compiled) =>
    Plan.$is("Struct")(compiled.plan) || Plan.$is("Choice")(compiled.plan)
      ? Result.succeed(compiled.plan)
      : failAt([], "the root of a document must be a struct, a class, or a union of them"),
  );

// -----------------------------------------------------------------------------
// Decoding: XML → string tree
// -----------------------------------------------------------------------------

type Tree = Schema.StringTree;
type Read = Result.Result<Tree, XmlBindError>;

const matchesName = (el: XmlElement, local: string, namespace?: Option.Option<string>) =>
  el.name.local === local &&
  (namespace === undefined || sameNamespace(el.name.namespace, namespace));

const matchesNamed = (el: XmlElement, struct: StructPlan) =>
  Option.match(struct.named, {
    onNone: () => Option.contains(struct.defaultName, el.name.local),
    onSome: (given) => matchesName(el, given.name, given.namespace),
  });

const childElements = (el: XmlElement, accept: (child: XmlElement) => boolean) =>
  Array.filter(el.elements, accept);

const memberOf = (members: ReadonlyArray<Member>, el: XmlElement) =>
  Array.findFirst(members, (member) => matchesNamed(el, member.struct));

const ownText = (el: XmlElement): string =>
  Array.reduce(el.children, "", (out, node) =>
    isXmlText(node) || isXmlCData(node) ? out + node.data : out,
  );

const describe = (el: XmlElement) => `<${el.name.qualified}>`;

const readElement = (plan: Plan, el: XmlElement, path: Path): Read =>
  Plan.$match(plan, {
    Leaf: (): Read => Result.succeed(el.textContent),
    Struct: ({ struct }) => readStruct(struct, el, path),
    List: () => failAt(path, "an array must be a field of a struct"),
    Choice: ({ members }) =>
      Option.match(memberOf(members, el), {
        onNone: () => failAt(path, `no member of the union is named ${describe(el)}`),
        onSome: (member) => readStruct(member.struct, el, path),
      }),
  });

const readStruct = (struct: StructPlan, el: XmlElement, path: Path): Read =>
  Result.gen(function* () {
    const fields = yield* struct.fields().pipe(Result.mapError(under(path)));
    const entries = yield* Result.all(
      Array.map(fields, (field) => readField(field, el, [...path, field.key])),
    );

    return Record.fromEntries(Array.getSomes(entries));
  });

/** Does `child` belong to a field of this plan? A choice's elements are named by its members. */
const accepts = (fieldPlan: FieldPlan, plan: Plan) => (child: XmlElement) =>
  Plan.$is("Choice")(plan)
    ? Option.isSome(memberOf(plan.members, child))
    : matchesName(child, fieldPlan.local, fieldPlan.namespace);

const readField = (
  fieldPlan: FieldPlan,
  el: XmlElement,
  path: Path,
): Result.Result<Option.Option<readonly [string, Tree]>, XmlBindError> => {
  const entry = (value: Tree) => Option.some([fieldPlan.key, value] as const);
  if (Option.isSome(fieldPlan.implicit)) return Result.succeed(entry(fieldPlan.implicit.value));
  if (fieldPlan.node === "text") return Result.succeed(entry(ownText(el)));
  if (fieldPlan.node === "attribute") {
    const value = el.attributeNS(fieldPlan.namespace ?? Option.none(), fieldPlan.local);
    return Result.succeed(
      Option.flatMap(value, (innerValue) =>
        entry(
          Plan.$is("List")(fieldPlan.plan)
            ? Array.filter(innerValue.split(/\s+/), (part) => part !== "")
            : innerValue,
        ),
      ),
    );
  }
  const container = Option.match(fieldPlan.wrapper, {
    onNone: () => Option.some(el),
    onSome: (wrapper) =>
      Array.findFirst(el.elements, (xmlElement) =>
        matchesName(xmlElement, wrapper, fieldPlan.namespace),
      ),
  });
  return Option.match(container, {
    onNone: () => Result.succeed(Option.none()),
    onSome: (parent) => {
      if (Plan.$is("List")(fieldPlan.plan)) {
        const item = fieldPlan.plan.item;
        const children = childElements(parent, accepts(fieldPlan, item));
        return Result.map(
          Result.all(
            Array.map(children, (child, index) => readElement(item, child, [...path, index])),
          ),
          entry,
        );
      }
      const plan = fieldPlan.plan;
      return Option.match(Array.findFirst(parent.elements, accepts(fieldPlan, plan)), {
        onNone: () => Result.succeed(Option.none()),
        onSome: (child) => Result.map(readElement(plan, child, path), entry),
      });
    },
  });
};

const readRoot = (plan: Plan, el: XmlElement): Read => {
  const given = Plan.$is("Struct")(plan) ? plan.struct.named : Option.none();
  return Option.isSome(given) && !matchesName(el, given.value.name, given.value.namespace)
    ? failAt([], `expected the element <${given.value.name}> but found ${describe(el)}`)
    : readElement(plan, el, []);
};

// -----------------------------------------------------------------------------
// Encoding: string tree → XML
// -----------------------------------------------------------------------------

type Written = Result.Result<ReadonlyArray<XmlNode>, XmlBindError>;

interface Content {
  readonly attributes: ReadonlyArray<XmlAttribute>;
  readonly children: ReadonlyArray<XmlNode>;
}

const asString = (value: Tree, path: Path): Result.Result<string, XmlBindError> =>
  Predicate.isString(value) ? Result.succeed(value) : failAt(path, "expected a string leaf");

const isList = (value: Tree): value is ReadonlyArray<Tree> => Array.isArray(value);

/** Is this node a record? A non-array object in a string tree is a record of string trees. */
const isTreeRecord = (value: Tree): value is Exclude<Extract<Tree, object>, ReadonlyArray<Tree>> =>
  Predicate.isObject(value) && !isList(value);

const asList = (value: Tree, path: Path): Result.Result<ReadonlyArray<Tree>, XmlBindError> =>
  isList(value) ? Result.succeed(value) : failAt(path, "expected an array");

const asRecord = (
  value: Tree,
  path: Path,
): Result.Result<Record.ReadonlyRecord<string, Tree>, XmlBindError> =>
  isTreeRecord(value) ? Result.succeed(value) : failAt(path, "expected an object");

const elementName = (struct: StructPlan, inherited: Option.Option<string>, path: Path) =>
  Option.match(struct.defaultName, {
    onNone: () => failAt(path, "the element has no name: annotate it with Xml.Bind.named"),
    onSome: (local) => {
      const given = Option.getOrUndefined(struct.named);
      return Result.succeed(
        new QName({
          prefix: Option.fromUndefinedOr(given?.prefix),
          local,
          namespace: given?.namespace ?? inherited,
        }),
      );
    },
  });

const writeStruct = (
  struct: StructPlan,
  value: Tree,
  name: QName,
  path: Path,
): Result.Result<XmlElement, XmlBindError> =>
  Result.gen(function* () {
    const fields = yield* struct.fields().pipe(Result.mapError(under(path)));
    const record = yield* asRecord(value, path);
    const parts = yield* Result.all(
      Array.map(fields, (field) =>
        writeField(field, record[field.key], name.namespace, [...path, field.key]),
      ),
    );

    return new XmlElement({
      name,
      attributes: Array.flatMap(parts, (part) => part.attributes),
      children: Array.flatMap(parts, (part) => part.children),
    });
  });

const nothing: Content = { attributes: [], children: [] };

const writeField = (
  fieldPlan: FieldPlan,
  value: Tree,
  inherited: Option.Option<string>,
  path: Path,
): Result.Result<Content, XmlBindError> => {
  if (value === undefined || Option.isSome(fieldPlan.implicit)) return Result.succeed(nothing);
  if (fieldPlan.node === "attribute") {
    const written = isList(value)
      ? Result.map(
          Result.all(
            Array.map(value, (innerValue, index) => asString(innerValue, [...path, index])),
          ),
          Array.join(" "),
        )
      : asString(value, path);
    return Result.map(written, (innerValue) => ({
      attributes: [
        new XmlAttribute({
          name: new QName({
            prefix: fieldPlan.prefix,
            local: fieldPlan.local,
            namespace: fieldPlan.namespace ?? Option.none(),
          }),
          value: innerValue,
        }),
      ],
      children: [],
    }));
  }
  if (fieldPlan.node === "text")
    return Result.map(asString(value, path), (innerValue) => ({
      attributes: [],
      children: [new XmlText({ data: innerValue })],
    }));
  const namespace = fieldPlan.namespace ?? inherited;
  const items = Plan.$is("List")(fieldPlan.plan)
    ? Result.flatMap(asList(value, path), (list) =>
        Result.map(
          Result.all(
            Array.map(list, (innerValue, index) =>
              writeItem(
                fieldPlan,
                Plan.$is("List")(fieldPlan.plan) ? fieldPlan.plan.item : fieldPlan.plan,
                innerValue,
                namespace,
                [...path, index],
              ),
            ),
          ),
          Array.flatten,
        ),
      )
    : writeItem(fieldPlan, fieldPlan.plan, value, namespace, path);
  return Result.map(items, (children) => ({
    attributes: [],
    children: Option.match(fieldPlan.wrapper, {
      onNone: () => children,
      onSome: (wrapper) => [
        new XmlElement({
          name: new QName({ prefix: fieldPlan.prefix, local: wrapper, namespace }),
          attributes: [],
          children,
        }),
      ],
    }),
  }));
};

const writeItem = (
  fieldPlan: FieldPlan,
  plan: Plan,
  value: Tree,
  namespace: Option.Option<string>,
  path: Path,
): Written => {
  const name = (inner?: Option.Option<string>) =>
    new QName({
      prefix: fieldPlan.prefix,
      local: fieldPlan.local,
      namespace: fieldPlan.namespace === undefined && inner !== undefined ? inner : namespace,
    });
  return Plan.$match(plan, {
    Leaf: (): Written =>
      Result.map(asString(value, path), (innerValue) => [
        new XmlElement({
          name: name(),
          attributes: [],
          children: [new XmlText({ data: innerValue })],
        }),
      ]),
    Struct: ({ struct }) =>
      Result.map(
        writeStruct(struct, value, name(Option.getOrUndefined(struct.named)?.namespace), path),
        Array.of,
      ),
    List: () => failAt(path, "an array of arrays has no XML mapping"),
    Choice: ({ members }) => Result.map(writeChoice(members, value, namespace, path), Array.of),
  });
};

const writeChoice = (
  members: ReadonlyArray<Member>,
  value: Tree,
  inherited: Option.Option<string>,
  path: Path,
): Result.Result<XmlElement, XmlBindError> =>
  Option.match(
    Array.findFirst(members, (member) => member.is(value)),
    {
      onNone: () => failAt(path, "the value matches no member of the union"),
      onSome: (member) =>
        Result.flatMap(elementName(member.struct, inherited, path), (name) =>
          writeStruct(member.struct, value, name, path),
        ),
    },
  );

const writeRoot = (plan: Plan, value: Tree): Result.Result<XmlElement, XmlBindError> =>
  Plan.$match(plan, {
    Struct: ({ struct }) =>
      Result.flatMap(elementName(struct, Option.none(), []), (name) =>
        writeStruct(struct, value, name, []),
      ),
    Choice: ({ members }) => writeChoice(members, value, Option.none(), []),
    Leaf: () => failAt([], "the root of a document must be a struct"),
    List: () => failAt([], "the root of a document must be a struct"),
  });

// -----------------------------------------------------------------------------
// The public API
// -----------------------------------------------------------------------------

/**
 * Decode an element (a parsed document's root, or a subtree from `Sax.select`) into the schema's type.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 * import * as Stream from "effect/Stream"
 * import { Sax, Xml } from "@thomasfosterau/effect-xml"
 *
 * const Row = Schema.Struct({
 *   r: Schema.FiniteFromString.pipe(Xml.Bind.attribute()),
 *   v: Schema.String
 * })
 *
 * const rows = Stream.make(`<sheet><row r="1"><v>a</v></row><row r="2"><v>b</v></row></sheet>`).pipe(
 *   Sax.tokenize(),
 *   Sax.select("/sheet/row"),
 *   Stream.mapEffect(Xml.Bind.decodeElement(Row)),
 *   Stream.runCollect
 * )
 * console.log(Effect.runSync(rows)) // [{ r: 1, v: "a" }, { r: 2, v: "b" }]
 * ```
 *
 * @since 0.1.0
 * @category decoding
 */
export const decodeElement = <S extends Schema.Top>(
  schema: S,
  options?: SchemaAST.ParseOptions,
): ((
  element: XmlElement,
) => Effect.Effect<S["Type"], XmlBindError | Schema.SchemaError, S["DecodingServices"]>) => {
  const codec = Schema.toCodecStringTree(schema);
  const decodeTree = Schema.decodeUnknownEffect(codec, options);
  return (root) =>
    Effect.suspend(() =>
      Result.match(
        Result.flatMap(compileRoot(codec.ast), (plan) => readRoot(plan, root)),
        {
          onFailure: (
            error,
          ): Effect.Effect<S["Type"], XmlBindError | Schema.SchemaError, S["DecodingServices"]> =>
            Effect.fail(error),
          onSuccess: (tree) => decodeTree(tree),
        },
      ),
    );
};

/**
 * Options for {@link decode}: the XML parse options, plus the schema's parse options.
 *
 * @since 0.1.0
 * @category options
 */
export interface DecodeOptions extends ParseOptions {
  /** Options for the schema decode (`errors: "all"`, `onExcessProperty`, …). */
  readonly schemaOptions?: SchemaAST.ParseOptions;
}

/**
 * Parse an XML string and decode its root element into the schema's type.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * class Author extends Schema.Class<Author>("Author")({
 *   id: Schema.String.pipe(Xml.Bind.attribute()),
 *   name: Schema.String
 * }) {}
 *
 * class Book extends Schema.Class<Book>("Book")(
 *   {
 *     isbn: Schema.String.pipe(Xml.Bind.attribute()),
 *     title: Schema.String,
 *     year: Schema.FiniteFromString,
 *     authors: Schema.Array(Author).pipe(Xml.Bind.element("author")),
 *     subtitle: Schema.optional(Schema.String)
 *   },
 *   Xml.Bind.annotations.named("book")
 * ) {}
 *
 * const book = Effect.runSync(
 *   Xml.Bind.decode(Book)(
 *     `<book isbn="978-0441013593">
 *        <title>Dune</title>
 *        <year>1965</year>
 *        <author id="fh"><name>Frank Herbert</name></author>
 *      </book>`
 *   )
 * )
 * console.log(book.year, book.authors[0]?.name) // 1965 "Frank Herbert"
 * ```
 *
 * @since 0.1.0
 * @category decoding
 */
export const decode = <S extends Schema.Top>(
  schema: S,
  options?: DecodeOptions,
): ((
  input: string,
) => Effect.Effect<
  S["Type"],
  SaxError | XmlBindError | Schema.SchemaError,
  S["DecodingServices"]
>) => {
  const decodeRoot = decodeElement(schema, options?.schemaOptions);
  return (input) => Effect.flatMap(parse(input, options), (doc) => decodeRoot(doc.root));
};

/**
 * Encode a value of the schema's type into an element.
 *
 * @since 0.1.0
 * @category encoding
 */
export const encodeElement = <S extends Schema.Top>(
  schema: S,
  options?: SchemaAST.ParseOptions,
): ((
  value: S["Type"],
) => Effect.Effect<XmlElement, XmlBindError | Schema.SchemaError, S["EncodingServices"]>) => {
  const codec = Schema.toCodecStringTree(schema);
  const encodeTree = Schema.encodeUnknownEffect(codec, options);
  return (value) =>
    Effect.flatMap(encodeTree(value), (tree) =>
      Effect.fromResult(Result.flatMap(compileRoot(codec.ast), (plan) => writeRoot(plan, tree))),
    );
};

/**
 * Options for {@link encode}: the writer's options, plus the schema's parse options.
 *
 * @since 0.1.0
 * @category options
 */
export interface EncodeOptions extends WriterOptions {
  /** Options for the schema encode. */
  readonly schemaOptions?: SchemaAST.ParseOptions;
}

/**
 * Encode a value of the schema's type as an XML string, declaring the namespaces it uses.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Option from "effect/Option"
 * import * as Schema from "effect/Schema"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * const Note = Schema.Struct({
 *   id: Schema.Finite.pipe(Xml.Bind.attribute()),
 *   to: Schema.String,
 *   body: Schema.String
 * }).pipe(Xml.Bind.named({ name: "note", namespace: Option.some("urn:notes") }))
 *
 * const xml = Effect.runSync(Xml.Bind.encode(Note)({ id: 1, to: "Tove", body: "Hi" }))
 * console.log(xml) // <note xmlns="urn:notes" id="1"><to>Tove</to><body>Hi</body></note>
 * ```
 *
 * @since 0.1.0
 * @category encoding
 */
export const encode = <S extends Schema.Top>(
  schema: S,
  options?: EncodeOptions,
): ((
  value: S["Type"],
) => Effect.Effect<
  string,
  XmlBindError | Schema.SchemaError | SerializationError,
  S["EncodingServices"]
>) => {
  const toElement = encodeElement(schema, options?.schemaOptions);
  return (value) => Effect.flatMap(toElement(value), (el) => serialize(el, options));
};
