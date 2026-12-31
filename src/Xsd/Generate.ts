/**
 * Generating a TypeScript module from a compiled schema: a `Schema` and its
 * type per type, the model as a literal, and a parser per global element that
 * decodes through its element's schema (with a stream, named in `streams`,
 * per child of the root element that can occur more than once).
 */
import * as Array from "effect/Array";
import * as Data from "effect/Data";
import * as HashSet from "effect/HashSet";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  derivedTypes,
  localOf,
  typeOf,
  anyType,
  type ElementSlot,
  type Layout,
} from "../internal/xsd/components.ts";
import { normalize, type SimpleChecker } from "../internal/xsd/datatypes.ts";
import { quote } from "../internal/quote.ts";
import { Runtime } from "../internal/xsd/runtime.ts";
import type { XsdSchemaError } from "./Error.ts";
import type { ComplexType, Model } from "./Model.ts";

/**
 * Options for {@link generate}.
 *
 * @since 0.1.0
 * @category options
 */
export interface GenerateOptions {
  /** The module the generated code imports the library from (default `"@thomasfosterau/effect-xml"`). */
  readonly importFrom?: string;
  /** The global elements (expanded names) to write parsers for; all of them by default. */
  readonly roots?: ReadonlyArray<string>;
  /** A line saying where the schema came from, for the generated file's header. */
  readonly source?: string;
}

const reserved: ReadonlyArray<string> =
  "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with as implements interface let package private protected public static yield any boolean number string symbol bigint object never unknown undefined await type".split(
    " ",
  );

const words = (name: string): ReadonlyArray<string> =>
  Array.filter(name.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/), (part) => part !== "");

const pascal = (name: string): string => {
  const out = Array.map(words(name), (word) => word.charAt(0).toUpperCase() + word.slice(1)).join(
    "",
  );
  return out === "" || /^\d/.test(out) ? `T${out}` : out;
};

const camel = (name: string): string => {
  const pascalText = pascal(name);
  const out = pascalText.charAt(0).toLowerCase() + pascalText.slice(1);
  return reserved.includes(out) ? `${out}_` : out;
};

/** The first of `name`, `name2`, `name3`, … not in `taken`. */
const fresh = (taken: ReadonlyArray<string>, name: string, count = 1): string => {
  const candidate = count === 1 ? name : `${name}${count}`;
  return taken.includes(candidate) || reserved.includes(candidate)
    ? fresh(taken, name, count + 1)
    : candidate;
};

const propertyKey = (name: string): string =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : quote(name);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

/** The names a generated module binds itself or uses, which no type or parser may take. */
const moduleBindings = [
  "model",
  "Xsd",
  "Xml",
  "Schema",
  "BigDecimal",
  "Option",
  "ReadonlyArray",
  "Readonly",
  "Record",
  "Uint8Array",
];

/** Uniquely named: each wanted name, numbered when it is taken. */
const uniquely = (
  wanted: ReadonlyArray<readonly [string, string]>,
): ReadonlyArray<readonly [string, string]> =>
  Array.reduce(wanted, Array.empty<readonly [string, string]>(), (out, [key, name]) => [
    ...out,
    [
      key,
      fresh(
        Array.map(out, ([, text]) => text),
        name,
      ),
    ] as const,
  ]);

/** The TypeScript names given to the schema's types. */
const nameTypes = (model: Model): Readonly<Record<string, string>> => {
  const named = Array.filter(Record.keys(model.types), (key) => !key.startsWith("#"));
  // Anonymous complex types are named after the first element that has them, global ones first.
  const elements = Record.toEntries(model.elements);
  const ordered = [
    ...Array.filter(elements, ([key]) => !key.startsWith("#")),
    ...Array.filter(elements, ([key]) => key.startsWith("#")),
  ];
  const anonymous = Array.dedupeWith(
    Array.filter(
      ordered,
      ([, decl]) =>
        decl.type.startsWith("#") &&
        Option.exists(typeOf(model, decl.type), (typeDefinition) =>
          Predicate.isTagged(typeDefinition, "ComplexType"),
        ),
    ),
    ([, first], [, second]) => first.type === second.type,
  );
  return Record.fromEntries(
    Array.drop(
      uniquely([
        ...Array.map(moduleBindings, (moduleBinding) => [moduleBinding, moduleBinding] as const),
        ...Array.map(named, (key) => [key, pascal(localOf(key))] as const),
        ...Array.map(anonymous, ([, decl]) => [decl.type, pascal(localOf(decl.name))] as const),
      ]),
      moduleBindings.length,
    ),
  );
};

const quoted = (normalized: string): Option.Option<string> => Option.some(quote(normalized));

/** How an enumerated value of each kind is written as a TypeScript literal, where it can be. */
interface Literals {
  readonly [key: string]: (normalized: string) => Option.Option<string>;
}

const literals: Literals = {
  string: quoted,
  temporal: quoted,
  duration: quoted,
  qname: quoted,
  number: (value) =>
    /^[+-]?\d+(\.\d+)?$/.test(value) ? Option.some(String(Number(value))) : Option.none(),
  integer: (value) =>
    /^[+-]?\d+$/.test(value) ? Option.some(`${BigInt(value.replace(/^\+/, ""))}n`) : Option.none(),
  boolean: (value) => Option.some(value === "true" || value === "1" ? "true" : "false"),
};

/** A literal of a simple type's value, if an enumerated lexical form can be written as one. */
const literal = (checker: SimpleChecker, lexical: string): Option.Option<string> =>
  Option.flatMap(
    Record.get<string, (normalized: string) => Option.Option<string>>(literals, checker.kind),
    (write) => write(normalize(lexical, checker.whiteSpace)),
  );

/** How a value kind is written: its TypeScript type and its schema. */
interface KindCode {
  readonly [kind: string]: readonly [ts: string, schema: string];
}

const kindCode: KindCode = {
  string: ["string", "Schema.String"],
  temporal: ["string", "Schema.String"],
  duration: ["string", "Schema.String"],
  qname: ["string", "Schema.String"],
  boolean: ["boolean", "Schema.Boolean"],
  decimal: ["BigDecimal.BigDecimal", "Schema.BigDecimal"],
  integer: ["bigint", "Schema.BigInt"],
  int: ["number", "Schema.Int"],
  number: ["number", "Schema.Number"],
  binary: ["Uint8Array", "Schema.Uint8Array"],
};

/** A simple type's value space, which its TypeScript type and its schema are written from. */
type Space = Data.TaggedEnum<{
  Atom: { readonly kind: string };
  Literals: { readonly values: Array.NonEmptyReadonlyArray<string> };
  List: { readonly item: Space };
  Union: { readonly members: Array.NonEmptyReadonlyArray<Space> };
}>;

const Space = Data.taggedEnum<Space>();

/** A simple type's value space. */
const spaceOf = (checker: SimpleChecker): Space => {
  const enumerated = Option.flatMap(Option.fromNullishOr(checker.enumeration), (values) =>
    Option.all(Array.map(values, (value) => literal(checker, value))),
  );
  if (Option.isSome(enumerated) && Array.isReadonlyArrayNonEmpty(enumerated.value))
    return Space.Literals({ values: Array.dedupe(enumerated.value) });
  if (checker.kind === "list")
    return Space.List({
      item: checker.item === undefined ? Space.Atom({ kind: "string" }) : spaceOf(checker.item),
    });
  const members = checker.members ?? [];
  if (checker.kind === "union")
    return Array.isReadonlyArrayNonEmpty(members)
      ? Space.Union({ members: Array.map(members, spaceOf) })
      : Space.Atom({ kind: "string" });
  // Integers that fit a `number` (`int`, `short`, …) are checked as integers.
  return Space.Atom({
    kind: checker.kind === "number" && checker.primitive === "decimal" ? "int" : checker.kind,
  });
};

const wrap = (ts: string): string => (ts.includes(" | ") ? `(${ts})` : ts);

/** The TypeScript type of a value space. */
const spaceTs: (space: Space) => string = Space.$match({
  Atom: ({ kind }) => kindCode[kind]?.[0] ?? "string",
  Literals: ({ values }) => values.join(" | "),
  List: ({ item }) => `ReadonlyArray<${wrap(spaceTs(item))}>`,
  Union: ({ members }) => Array.dedupe(Array.map(members, spaceTs)).join(" | "),
});

const literalsSchema = (values: ReadonlyArray<string>): string =>
  values.length === 1
    ? `Schema.Literal(${values.join("")})`
    : `Schema.Literals([${values.join(", ")}])`;

/** A union of schemas, or the one schema when there is only one. */
const union = (schemas: ReadonlyArray<string>): string => {
  const distinct = Array.dedupe(schemas);
  return distinct.length === 1 ? distinct.join("") : `Schema.Union([${distinct.join(", ")}])`;
};

/** The literals of a union whose members are all enumerations, merged. */
const unionLiterals = (members: ReadonlyArray<Space>): Option.Option<ReadonlyArray<string>> =>
  Option.map(
    Option.all(
      Array.map(members, (member) =>
        Space.$is("Literals")(member) ? Option.some(member.values) : Option.none(),
      ),
    ),
    (values) => Array.dedupe(Array.flatten(values)),
  );

/** The schema of a value space. */
const spaceSchema: (space: Space) => string = Space.$match({
  Atom: ({ kind }) => kindCode[kind]?.[1] ?? "Schema.String",
  Literals: ({ values }) => literalsSchema(values),
  List: ({ item }) => `Schema.Array(${spaceSchema(item)})`,
  Union: ({ members }) =>
    Option.match(unionLiterals(members), {
      onNone: () => union(Array.map(members, spaceSchema)),
      onSome: literalsSchema,
    }),
});

/** Whether a value space's TypeScript type names `BigDecimal`. */
const usesDecimal: (space: Space) => boolean = Space.$match({
  Atom: ({ kind }) => kind === "decimal",
  Literals: () => false,
  List: ({ item }) => usesDecimal(item),
  Union: ({ members }) => Array.some(members, usesDecimal),
});

/** The nodes reachable from `start`, `start` included. */
const closure =
  (edges: (node: string) => ReadonlyArray<string>) =>
  (start: string): HashSet.HashSet<string> => {
    const grow = (
      frontier: ReadonlyArray<string>,
      seen: HashSet.HashSet<string>,
    ): HashSet.HashSet<string> => {
      const next = Array.dedupe(
        Array.filter(Array.flatMap(frontier, edges), (node) => !HashSet.has(seen, node)),
      );
      return Array.isReadonlyArrayEmpty(next)
        ? seen
        : grow(
            next,
            Array.reduce(next, seen, (set, node) => HashSet.add(set, node)),
          );
    };
    return grow([start], HashSet.make(start));
  };

/**
 * Write a TypeScript module for a compiled schema: a `Schema` for the values
 * of each type, with its type alias, the model itself (so nothing is compiled
 * at run time), and a {@link Parser} for each global element that decodes
 * through its element's schema.
 *
 * Each schema describes the {@link XsdValue} validation builds and decodes
 * it as it is: its `Encoded` and `Type` are the same, and the module's types
 * are its schemas' (`export type Line = typeof Line.Type`). Simple types are
 * `Schema.String`, `Schema.Boolean`, `Schema.Int` (integers that fit a
 * `number`), `Schema.Number` (`float`, `double`), `Schema.BigInt`,
 * `Schema.BigDecimal`, `Schema.Uint8Array`, `Schema.Array` of the item for a
 * list and `Schema.Union` of the members for a union; enumerations of
 * strings, numbers and booleans are `Schema.Literals`. Complex types are
 * `Schema.Struct`s laid out as {@link XsdRecord} describes: an optional
 * property is a `Schema.optionalKey`, a nillable element a `Schema.Option`,
 * wildcard matches DOM elements (`Schema.toType(Xml.XmlElement)`) and an
 * `xs:anyType` element an {@link XsdRecord}. An element whose declared type
 * has named derived types may hold any of them (by `xsi:type`): its schema is
 * the union, each derived type marked with its `$type` and listed before the
 * declared type, whose schema would otherwise take (and strip) their values.
 * A type whose values can contain its own is written out as an object type,
 * which its schema's `Schema.suspend` references name. Property names are
 * written as strings, as they are XML names; parsers are named after their
 * elements in camel case, schemas and types in Pascal case.
 *
 * The module imports only `effect/Schema` (and, for written-out types,
 * `effect/BigDecimal` and `effect/Option` types) and the library's `Xsd` and
 * `Xml` namespaces from `importFrom`.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Xsd } from "@thomasfosterau/effect-xml"
 *
 * const model = Effect.runSync(
 *   Xsd.compile(`
 *     <xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
 *       <xs:element name="greeting" type="xs:string"/>
 *     </xs:schema>`)
 * )
 * const source = Effect.runSync(Xsd.generate(model))
 * console.log(source.includes(`export const greeting = Xsd.parser(model, "greeting", Schema.String);`)) // true
 * ```
 *
 * @since 0.1.0
 * @category generating
 */
export const generate = (
  model: Model,
  options?: GenerateOptions,
): Effect.Effect<string, XsdSchemaError> =>
  Effect.suspend(() => {
    const runtime = new Runtime(model);
    const failed = Array.findFirst(Record.keys(model.types), (key) =>
      Result.isFailure(runtime.type(key)),
    );
    if (Option.isSome(failed)) return Effect.as(Effect.fromResult(runtime.type(failed.value)), "");
    return Effect.succeed(write(model, runtime, options));
  });

/** One of the types an element's values may have, as a schema. */
interface Alternative {
  /** The complex type it is made from, when it references one. */
  readonly type: Option.Option<string>;
  /** Its TypeScript type, for a suspended reference's annotation. */
  readonly ts: string;
  readonly schema: string;
}

/** The simple type of a complex type's simple content. */
const contentType = (def: ComplexType): Option.Option<string> =>
  Predicate.isTagged(def.content, "Simple") ? Option.some(def.content.type) : Option.none();

/** A reference to a type in the same cycle is suspended, as the type may not be declared yet. */
const reference =
  (cycle: ReadonlyArray<string>) =>
  (alt: Alternative): string =>
    Option.exists(alt.type, (text) => cycle.includes(text))
      ? `Schema.suspend((): Schema.Codec<${alt.ts}> => ${alt.schema})`
      : alt.schema;

const write = (model: Model, runtime: Runtime, options?: GenerateOptions): string => {
  const names = nameTypes(model);
  const used = { decimal: false, xml: false, option: false };

  const isComplex = (key: string): boolean =>
    Option.exists(typeOf(model, key), (typeDefinition) =>
      Predicate.isTagged(typeDefinition, "ComplexType"),
    );

  const spaceAt = (key: string): Space =>
    Option.match(Result.getSuccess(runtime.checker(key)), {
      onNone: () => Space.Atom({ kind: "string" }),
      onSome: spaceOf,
    });

  // ---- TypeScript types: written for the interfaces of recursive types ----

  const simpleTs = (key: string): string => {
    const name = names[key];
    if (name !== undefined) return name;
    const space = spaceAt(key);
    if (usesDecimal(space)) used.decimal = true;
    return spaceTs(space);
  };

  /** The type of a type's values, by reference. */
  const typeTs = (key: string): string => {
    if (key === anyType) return "Xsd.XsdRecord";
    return isComplex(key) ? (names[key] ?? "Xsd.XsdRecord") : simpleTs(key);
  };

  /** The complex types derived from an element's declared type, which `xsi:type` may name. */
  const derivedOf = (type: string): ReadonlyArray<string> =>
    isComplex(type)
      ? Array.filter(
          derivedTypes(model, type),
          (derivedType) =>
            names[derivedType] !== undefined &&
            Option.exists(
              typeOf(model, derivedType),
              (typeDefinition) =>
                Predicate.isTagged(typeDefinition, "ComplexType") &&
                typeDefinition.abstract !== true,
            ),
        )
      : [];

  const isAbstract = (type: string): boolean =>
    Option.exists(
      typeOf(model, type),
      (typeDefinition) =>
        Predicate.isTagged(typeDefinition, "ComplexType") && typeDefinition.abstract === true,
    );

  const variantTs = (key: string): string => `${typeTs(key)} & { readonly $type: ${quote(key)} }`;

  /** The type of an element's values: its type, or any named type derived from it, as an `Option` if nillable. */
  const elementTs = (declKey: string): string =>
    Option.match(runtime.element(declKey), {
      onNone: () => "Xsd.XsdValue",
      onSome: (decl) => {
        const derived = derivedOf(decl.type);
        const alternatives = [
          ...(isAbstract(decl.type) && Array.isReadonlyArrayNonEmpty(derived)
            ? []
            : [typeTs(decl.type)]),
          ...Array.map(derived, (key) => `(${variantTs(key)})`),
        ].join(" | ");
        if (decl.nillable !== true) return alternatives;
        used.option = true;
        return `Option.Option<${alternatives}>`;
      },
    });

  const slotTs = (slot: ElementSlot): string =>
    Array.dedupe(Array.map(slot.elements, elementTs)).join(" | ");

  const membersTs = (layout: Layout, def: ComplexType): ReadonlyArray<string> => {
    if (layout.any) used.xml = true;
    return [
      ...Array.map(
        layout.attributes,
        (slot) =>
          `  /** The attribute ${slot.name}. */\n  readonly ${propertyKey(slot.property)}${slot.always ? "" : "?"}: ${simpleTs(slot.type)};`,
      ),
      ...Array.map(layout.elements, (slot) => {
        const ts = slotTs(slot);
        const doc = `  /** The element${slot.cardinality === "many" ? "s" : ""} ${slot.name}. */\n`;
        return slot.cardinality === "many"
          ? `${doc}  readonly ${propertyKey(slot.property)}: ReadonlyArray<${wrap(ts)}>;`
          : `${doc}  readonly ${propertyKey(slot.property)}${slot.cardinality === "optional" ? "?" : ""}: ${ts};`;
      }),
      ...(layout.text === "value"
        ? [
            `  /** The simple content. */\n  readonly $value: ${Option.match(contentType(def), { onNone: () => "string", onSome: simpleTs })};`,
          ]
        : []),
      ...(layout.text === "mixed"
        ? [`  /** The text of the mixed content. */\n  readonly $text: string;`]
        : []),
      ...(layout.any
        ? [
            `  /** Elements matched by wildcards. */\n  readonly $any: ReadonlyArray<Xml.XmlElement>;`,
          ]
        : []),
      ...(layout.anyAttribute
        ? [
            `  /** Attributes matched by \`anyAttribute\`, by expanded name. */\n  readonly $attributes?: Readonly<Record<string, string>>;`,
          ]
        : []),
    ];
  };

  // ---- Schemas ----

  const simpleSchema = (key: string): string => names[key] ?? spaceSchema(spaceAt(key));

  /** The schema of a type's values, by reference. */
  const typeSchema = (key: string): string => {
    if (key === anyType) return "Xsd.XsdRecord";
    return isComplex(key) ? (names[key] ?? "Xsd.XsdRecord") : simpleSchema(key);
  };

  /**
   * The schema of an element's values. The types derived from its declared
   * type come first: each has the properties of the declared type, and more.
   */
  const elementSchema = (declKey: string, cycle: ReadonlyArray<string>): string =>
    Option.match(runtime.element(declKey), {
      onNone: () => "Xsd.XsdValue",
      onSome: (decl) => {
        const derived = derivedOf(decl.type);
        const alternatives: ReadonlyArray<Alternative> = [
          ...Array.map(derived, (key) => ({
            type: Option.some(key),
            ts: variantTs(key),
            schema: `Schema.Struct({ ...${typeSchema(key)}.fields, "$type": Schema.Literal(${quote(key)}) })`,
          })),
          ...(isAbstract(decl.type) && Array.isReadonlyArrayNonEmpty(derived)
            ? []
            : [
                {
                  type: isComplex(decl.type) ? Option.some(decl.type) : Option.none(),
                  ts: names[decl.type] ?? "",
                  schema: typeSchema(decl.type),
                },
              ]),
        ];
        const schema = union(Array.map(alternatives, reference(cycle)));
        return decl.nillable === true ? `Schema.Option(${schema})` : schema;
      },
    });

  /** How many types derive from a declaration's type: more derived types sort first. */
  const derivedCount = (declKey: string): number =>
    Option.match(runtime.element(declKey), {
      onNone: () => 0,
      onSome: (decl) => derivedTypes(model, decl.type).length,
    });

  /**
   * The schema of a slot's values. Elements whose types derive from another's
   * come before it, so the other's schema doesn't take (and strip) their values.
   */
  const slotSchema = (slot: ElementSlot, cycle: ReadonlyArray<string>): string =>
    union(
      Array.map(Array.sortWith(slot.elements, derivedCount, Order.Number), (declKey) =>
        elementSchema(declKey, cycle),
      ),
    );

  const membersSchema = (
    layout: Layout,
    def: ComplexType,
    cycle: ReadonlyArray<string>,
  ): ReadonlyArray<string> => {
    if (layout.any) used.xml = true;
    return [
      ...Array.map(layout.attributes, (slot) => {
        const schema = simpleSchema(slot.type);
        return `  /** The attribute ${slot.name}. */\n  ${quote(slot.property)}: ${slot.always ? schema : `Schema.optionalKey(${schema})`},`;
      }),
      ...Array.map(layout.elements, (slot) => {
        const schema = slotSchema(slot, cycle);
        const doc = `  /** The element${slot.cardinality === "many" ? "s" : ""} ${slot.name}. */\n`;
        const field =
          slot.cardinality === "many"
            ? `Schema.Array(${schema})`
            : slot.cardinality === "optional"
              ? `Schema.optionalKey(${schema})`
              : schema;
        return `${doc}  ${quote(slot.property)}: ${field},`;
      }),
      ...(layout.text === "value"
        ? [
            `  /** The simple content. */\n  "$value": ${Option.match(contentType(def), { onNone: () => "Schema.String", onSome: simpleSchema })},`,
          ]
        : []),
      ...(layout.text === "mixed"
        ? [`  /** The text of the mixed content. */\n  "$text": Schema.String,`]
        : []),
      ...(layout.any
        ? [
            `  /** Elements matched by wildcards. */\n  "$any": Schema.Array(Schema.toType(Xml.XmlElement)),`,
          ]
        : []),
      ...(layout.anyAttribute
        ? [
            `  /** Attributes matched by \`anyAttribute\`, by expanded name. */\n  "$attributes": Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),`,
          ]
        : []),
    ];
  };

  // ---- Declarations ----

  const describe = (key: string): string => {
    const owner = Array.findFirst(Record.values(model.elements), (value) => value.type === key);
    return key.startsWith("#")
      ? `the type of the element ${Option.match(owner, { onNone: () => "", onSome: (elementDeclaration) => elementDeclaration.name })}`
      : `the type ${key}`;
  };

  const simpleDeclarations = Array.filterMap(Record.toEntries(names), ([key, name]) =>
    Option.exists(typeOf(model, key), (typeDefinition) =>
      Predicate.isTagged(typeDefinition, "SimpleType"),
    )
      ? Result.succeed(
          [
            `/** The schema of ${describe(key)}. */`,
            `export const ${name} = ${spaceSchema(spaceAt(key))};`,
            `/** The values of ${describe(key)}. */`,
            `export type ${name} = typeof ${name}.Type;`,
          ].join("\n"),
        )
      : Result.failVoid,
  );

  /** The complex types to declare, with their layouts. */
  const complexTypes = Array.filterMap(Record.toEntries(names), ([key]) =>
    Option.match(typeOf(model, key), {
      onNone: () => Result.failVoid,
      onSome: (def) =>
        Predicate.isTagged(def, "ComplexType")
          ? Result.match(runtime.type(key), {
              onFailure: () => Result.failVoid,
              onSuccess: (rt) =>
                Predicate.isTagged(rt, "Complex")
                  ? Result.succeed([key, def, rt.layout] as const)
                  : Result.failVoid,
            })
          : Result.failVoid,
    }),
  );
  const complexKeys = Array.map(complexTypes, ([key]) => key);
  const layouts = Record.fromEntries(
    Array.map(complexTypes, ([key, def, layout]) => [key, [def, layout] as const]),
  );

  /** The complex types a complex type's values contain. */
  const references = (key: string): ReadonlyArray<string> =>
    Option.match(Record.get(layouts, key), {
      onNone: () => [],
      onSome: ([, layout]) =>
        Array.filter(
          Array.flatMap(layout.elements, (slot) =>
            Array.flatMap(slot.elements, (declKey) =>
              Option.match(runtime.element(declKey), {
                onNone: () => [],
                onSome: (decl) => [decl.type, ...derivedOf(decl.type)],
              }),
            ),
          ),
          (text) => Record.has(layouts, text),
        ),
    });

  const complexDeclaration = (key: string, cycle: ReadonlyArray<string>): string =>
    Option.match(Record.get(layouts, key), {
      onNone: () => "",
      onSome: ([def, layout]) => {
        const name = names[key] ?? "";
        const fields = membersSchema(layout, def, cycle);
        const schema = Array.isReadonlyArrayEmpty(fields)
          ? `Schema.Struct({})`
          : `Schema.Struct({\n${fields.join("\n")}\n})`;
        const constant = [
          `/** The schema of ${describe(key)}. */`,
          `export const ${name} = ${schema};`,
        ];
        if (!Array.isReadonlyArrayNonEmpty(cycle))
          return [
            ...constant,
            `/** The values of ${describe(key)}. */`,
            `export type ${name} = typeof ${name}.Type;`,
          ].join("\n");
        // A recursive type is written out: its schema's type refers to it.
        const body = membersTs(layout, def);
        return [
          `/** The values of ${describe(key)}. */`,
          Array.isReadonlyArrayEmpty(body)
            ? `export type ${name} = Record<never, never>;`
            : `export type ${name} = {\n${body.join("\n")}\n};`,
          ...constant,
        ].join("\n");
      },
    });

  // Declared dependencies first: a type reaches strictly more types than any
  // type it reaches that doesn't reach it back. A type in a cycle (one some
  // type it references reaches back) is written out, and its references into
  // the cycle suspended.
  const edges = Record.fromEntries(
    Array.map(complexKeys, (complexKey) => [complexKey, references(complexKey)] as const),
  );
  const reach = Record.fromEntries(
    Array.map(
      complexKeys,
      (complexKey) => [complexKey, closure((name) => edges[name] ?? [])(complexKey)] as const,
    ),
  );
  const reaches = (from: string, to: string): boolean =>
    Option.exists(Record.get(reach, from), (set) => HashSet.has(set, to));
  const cycleOf = (key: string): ReadonlyArray<string> =>
    Array.some(edges[key] ?? [], (text) => reaches(text, key))
      ? Array.filter(
          complexKeys,
          (complexKey) => reaches(key, complexKey) && reaches(complexKey, key),
        )
      : [];
  const complexDeclarations = Array.map(
    Array.sortWith(
      complexKeys,
      (complexKey) =>
        Option.match(Record.get(reach, complexKey), { onNone: () => 0, onSome: HashSet.size }),
      Order.Number,
    ),
    (key) => complexDeclaration(key, cycleOf(key)),
  );

  // ---- Parsers ----

  const roots =
    options?.roots ?? Array.filter(Record.keys(model.elements), (key) => !key.startsWith("#"));
  const rootDecls = Array.filter(roots, (key) =>
    Option.exists(runtime.element(key), (decl) => decl.abstract !== true),
  );
  // The module's own bindings come first, so no parser can take their names.
  const parserNames = Array.drop(
    uniquely([
      ...Array.map(moduleBindings, (moduleBinding) => [moduleBinding, moduleBinding] as const),
      ...Array.map(rootDecls, (key) => [key, camel(localOf(key))] as const),
    ]),
    moduleBindings.length,
  );
  /** The child elements of a root that can occur more than once: the ones it gets a stream for. */
  const repeated = (key: string): ReadonlyArray<ElementSlot> =>
    Option.match(runtime.element(key), {
      onNone: () => [],
      onSome: (decl) =>
        Option.match(Record.get(layouts, decl.type), {
          onNone: () => [],
          onSome: ([, layout]) =>
            Array.filter(layout.elements, (slot) => slot.cardinality === "many"),
        }),
    });
  const parsers = Array.map(parserNames, ([key, name]) => {
    const doc = `/** A parser for documents whose root is <${localOf(key)}> (${key}). */`;
    const head = `export const ${name} = Xsd.parser(model, ${quote(key)}, ${elementSchema(key, [])}`;
    const slots = repeated(key);
    if (Array.isReadonlyArrayEmpty(slots)) return `${doc}\n${head});`;
    const children = Array.map(
      slots,
      (slot) =>
        `  /** Streams the <${localOf(slot.name)}> children (${slot.name}). */\n  ${propertyKey(slot.property)}: { element: ${quote(slot.name)}, schema: ${slotSchema(slot, [])} },`,
    );
    return [doc, `${head}, {`, ...children, `});`].join("\n");
  });

  const library = options?.importFrom ?? "@thomasfosterau/effect-xml";
  const header = [
    "// Generated by @thomasfosterau/effect-xml (Xsd.generate). Do not edit.",
    ...(options?.source === undefined ? [] : [`// Source: ${options.source}`]),
  ];
  const declarations = [...simpleDeclarations, ...complexDeclarations];
  const imports = [
    ...(used.decimal ? [`import type * as BigDecimal from "effect/BigDecimal";`] : []),
    ...(used.option ? [`import type * as Option from "effect/Option";`] : []),
    ...(Array.some([...declarations, ...parsers], (character) => character.includes("Schema."))
      ? [`import * as Schema from "effect/Schema";`]
      : []),
    `import { ${used.xml ? "Xml, " : ""}Xsd } from ${quote(library)};`,
  ];
  return (
    [
      header.join("\n"),
      imports.join("\n"),
      ...declarations,
      `/** The compiled schema. */\nexport const model: Xsd.Model = ${encodeJson(model)};`,
      ...parsers,
    ].join("\n\n") + "\n"
  );
};
