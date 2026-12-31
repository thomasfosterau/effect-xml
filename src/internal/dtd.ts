/**
 * The DOCTYPE internal subset, interpreted (with `dtd: "internal"`).
 *
 * {@link Dtd.declare} reads the internal subset's declarations (XML 1.0
 * §2.8, §3.2, §3.3, §4.2, §4.7): general entities and attribute-list
 * declarations are recorded; element and notation declarations, comments
 * and processing instructions are checked against their grammar (content
 * models, enumerations, public identifiers and all) and otherwise skipped.
 * Every entity value must be well-formed, parameter entities' included,
 * though nothing references them. External and parameter entities are never
 * fetched: a reference to an external entity, or any parameter entity
 * reference, is an error.
 *
 * References then resolve in two ways. An entity whose replacement text is
 * plain text is decoded where it is referenced, by the entity decoder
 * ({@link Dtd.resolve}). An entity whose replacement text contains markup is
 * a token of its own, which the SAX layer expands by lexing its replacement
 * text ({@link Dtd.isMarkup}). Both count against one expansion budget, and
 * nesting is bounded, so recursive and exponential ("billion laughs")
 * entities fail with typed errors.
 */
import { type ParseError, Parser, Token } from "@thomasfosterau/effect-parse";
import * as Array from "effect/Array";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import { resolveLimits, type Limits } from "../Limits.ts";
import { isXmlChar, type EntityResolver, type ExpansionFailure } from "./entities.ts";
import {
  commentRest,
  ExternalID,
  PubidLiteral,
  subsetProcessingInstruction,
  SystemLiteral,
} from "./declarations.ts";
import { invalidNameAt, Name, Nmtoken } from "./names.ts";

/** An attribute declared in an `<!ATTLIST>`. */
export interface AttributeDecl {
  readonly name: string;
  /** Any type but CDATA: the value is normalized further (§3.3.3). */
  readonly tokenized: boolean;
  /** The default (or `#FIXED`) value, normalized; `null` for `#REQUIRED`/`#IMPLIED`. */
  readonly value: string | null;
  /** The replacement text the default holds: what each use of it adds to the expansion budget. */
  readonly charge: number;
}

/** The five predefined entities, by name. */
interface PredefinedEntities {
  readonly [name: string]: string;
}
const PREDEFINED: PredefinedEntities = { lt: "<", gt: ">", amp: "&", apos: "'", quot: '"' };

/** Collapse runs of spaces and trim: normalization for tokenized attribute types. */
export const collapse = (text: string): string => text.replace(/ +/g, " ").replace(/^ | $/g, "");

/** A character reference body (`#38`, `#x26`) as a string, or null if it isn't a valid one. */
const charRef = (body: string): string | null => {
  const match = /^#(?:x([0-9a-fA-F]+)|([0-9]+))$/.exec(body);
  if (match === null) return null;
  // One of the two groups matched.
  const cp = match[1] !== undefined ? parseInt(match[1], 16) : parseInt(match[2] ?? "", 10);
  return isXmlChar(cp) ? String.fromCodePoint(cp) : null;
};

// -----------------------------------------------------------------------------
// The internal subset grammar
// -----------------------------------------------------------------------------

type Decl =
  | {
      readonly _tag: "Entity";
      readonly name: string;
      readonly value: string | null;
      readonly parameter: boolean;
    }
  | {
      readonly _tag: "Attlist";
      readonly element: string;
      readonly attributes: ReadonlyArray<RawAttribute>;
    }
  | { readonly _tag: "Notation"; readonly name: string }
  | { readonly _tag: "Skip" };

interface RawAttribute {
  readonly name: string;
  readonly tokenized: boolean;
  readonly value: string | null;
}

const parser = Token.takeWhile(" \t\r\n", { min: 1 }).pipe(Parser.expected("whitespace"));
const S0 = Token.takeWhile(" \t\r\n");
const lit = Token.literal;
const quoted: Parser.Parser<string> = Parser.alt(
  Parser.delimited(lit('"'), Token.takeTill('"'), lit('"')),
  Parser.delimited(lit("'"), Token.takeTill("'"), lit("'")),
).pipe(Parser.expected("a quoted string"));

/** `NDataDecl ::= S 'NDATA' S Name` (general entities only, §4.2.2). */
const nDataDecl = Parser.seq(
  parser,
  lit("NDATA"),
  parser,
  Name.pipe(Parser.expected("a notation name")),
);

/** A parameter entity's `ExternalID`. */
const externalEntity: Parser.Parser<unknown> = ExternalID;
/** A general entity's `ExternalID NDataDecl?`. */
const unparsedEntity: Parser.Parser<unknown> = Parser.seq(ExternalID, Parser.optional(nDataDecl));

/**
 * `GEDecl ::= '<!ENTITY' S Name S EntityDef S? '>'` and
 * `PEDecl ::= '<!ENTITY' S '%' S Name S PEDef S? '>'`. A parameter entity
 * is always parsed, so it takes no `NDATA` (§4.2.2).
 */
const entityDecl: Parser.Parser<Decl> = Parser.gen(function* () {
  yield* lit("<!ENTITY");
  yield* parser;
  const parameter = (yield* Parser.optional(Parser.seq(lit("%"), parser))) !== undefined;
  // A Name: with namespace processing on, a colon in it is an error there.
  const name = yield* Name.pipe(Parser.expected("an entity name"));
  yield* parser;
  const value = yield* Parser.alt(
    quoted,
    Parser.as(parameter ? externalEntity : unparsedEntity, null),
  ).pipe(Parser.expected("an entity value or external identifier"));
  yield* S0;
  yield* lit(">");

  return { _tag: "Entity", name, value, parameter } as const;
});

/** `'|'` between the members of a group, with optional whitespace around it. */
const bar = Parser.seq(S0, lit("|"), S0);

/** `'(' S? item (S? '|' S? item)* S? ')'`: at least one item. */
const alternatives = (item: Parser.Parser<string>): Parser.Parser<true> =>
  Parser.as(
    Parser.seq(lit("("), S0, item, Parser.repeat(Parser.preceded(bar, item)), S0, lit(")")),
    true,
  );

/**
 * `AttType` (§3.3.1): `CDATA`, a tokenized type, a `NotationType`
 * (`'NOTATION' S '(' S? Name (S? '|' S? Name)* S? ')'`) or an `Enumeration`
 * (`'(' S? Nmtoken (S? '|' S? Nmtoken)* S? ')'`). True for every type but
 * CDATA.
 */
const attType: Parser.Parser<boolean> = Parser.alt(
  Parser.as(lit("CDATA"), false),
  Parser.preceded(
    Parser.seq(lit("NOTATION"), parser),
    Parser.cut(alternatives(Name.pipe(Parser.expected("a notation name")))),
  ),
  Parser.preceded(
    Parser.peek(lit("(")),
    Parser.cut(alternatives(Nmtoken.pipe(Parser.expected("a name token")))),
  ),
  ...["IDREFS", "IDREF", "ID", "ENTITY", "ENTITIES", "NMTOKENS", "NMTOKEN"].map((text) =>
    Parser.as(lit(text), true),
  ),
).pipe(Parser.expected("an attribute type"));

const defaultDecl: Parser.Parser<string | null> = Parser.alt(
  Parser.as(lit("#REQUIRED"), null),
  Parser.as(lit("#IMPLIED"), null),
  Parser.preceded(Parser.optional(Parser.seq(lit("#FIXED"), parser)), quoted),
).pipe(Parser.expected("a default value"));

const attDef: Parser.Parser<RawAttribute> = Parser.gen(function* () {
  yield* parser;
  const name = yield* Name;
  yield* parser;
  const tokenized = yield* attType;
  yield* parser;
  const value = yield* defaultDecl;

  return { name, tokenized, value };
});

const attlistDecl: Parser.Parser<Decl> = Parser.gen(function* () {
  yield* lit("<!ATTLIST");
  yield* parser;
  const element = yield* Name.pipe(Parser.expected("an element name"));
  const attributes = yield* Parser.repeat(Parser.backtrack(attDef));
  yield* S0;
  yield* lit(">");

  return { _tag: "Attlist", element, attributes } as const;
});

const skip: Decl = { _tag: "Skip" };

/** `('?' | '*' | '+')?`, directly after a name or a `)`. */
const occurrence = Parser.optional(Parser.alt(lit("?"), lit("*"), lit("+")));

/**
 * `choice ::= '(' S? cp ( S? '|' S? cp )+ S? ')'` or
 * `seq ::= '(' S? cp ( S? ',' S? cp )* S? ')'`: one kind of connector per
 * group, set by the first one.
 */
const group: Parser.Parser<true> = Parser.suspend(() =>
  Parser.gen(function* () {
    yield* lit("(");
    yield* S0;
    yield* cp;
    yield* S0;
    const connector = yield* Parser.optional(Parser.alt(lit("|"), lit(",")));
    if (connector !== undefined) {
      yield* S0;
      yield* cp;
      yield* Parser.repeat(Parser.preceded(Parser.seq(S0, lit(connector), S0), cp));
      yield* S0;
    }
    yield* lit(")").pipe(
      Parser.expected(connector === undefined ? '"|", "," or ")"' : `"${connector}" or ")"`),
    );

    return true as const;
  }),
);

/** `cp ::= (Name | choice | seq) ('?' | '*' | '+')?` */
const cp: Parser.Parser<unknown> = Parser.seq(
  Parser.alt(Name, group).pipe(Parser.expected("an element name or a group")),
  occurrence,
);

/**
 * `Mixed ::= '(' S? '#PCDATA' (S? '|' S? Name)* S? ')*' | '(' S? '#PCDATA' S? ')'`:
 * `#PCDATA` first, then element names only, and `*` once there are any.
 */
const mixedRest: Parser.Parser<true> = Parser.gen(function* () {
  const names = yield* Parser.repeat(
    Parser.preceded(bar, Name.pipe(Parser.expected("an element name"))),
  );
  yield* S0;
  yield* lit(")");
  if (Array.isReadonlyArrayNonEmpty(names)) yield* lit("*").pipe(Parser.expected('"*"'));
  else yield* Parser.optional(lit("*"));

  return true as const;
});

/** `contentspec ::= 'EMPTY' | 'ANY' | Mixed | children` (§3.2). */
const contentspec: Parser.Parser<unknown> = Parser.alt(
  lit("EMPTY"),
  lit("ANY"),
  Parser.preceded(Parser.seq(lit("("), S0, lit("#PCDATA")), Parser.cut(mixedRest)),
  Parser.seq(group, occurrence),
).pipe(Parser.expected("a content model"));

/** `elementdecl ::= '<!ELEMENT' S Name S contentspec S? '>'` */
const elementDecl: Parser.Parser<Decl> = Parser.as(
  Parser.seq(
    lit("<!ELEMENT"),
    parser,
    Name.pipe(Parser.expected("an element name")),
    parser,
    contentspec,
    S0,
    lit(">"),
  ),
  skip,
);

/** `NotationDecl ::= '<!NOTATION' S Name S (ExternalID | PublicID) S? '>'` (§4.7). */
const notationDecl: Parser.Parser<Decl> = Parser.map(
  Parser.seq(
    lit("<!NOTATION"),
    parser,
    Name.pipe(Parser.expected("a notation name")),
    parser,
    Parser.alt(
      Parser.seq(lit("SYSTEM"), parser, SystemLiteral),
      // `PublicID ::= 'PUBLIC' S PubidLiteral`, or a full ExternalID.
      Parser.seq(
        lit("PUBLIC"),
        parser,
        PubidLiteral,
        Parser.optional(Parser.seq(parser, SystemLiteral)),
      ),
    ).pipe(Parser.expected("an external or public identifier")),
    S0,
    lit(">"),
  ),
  ([, , name]): Decl => ({ _tag: "Notation", name }),
);

const commentDecl: Parser.Parser<Decl> = Parser.as(Parser.seq(lit("<!--"), commentRest), skip);
const piDecl: Parser.Parser<Decl> = Parser.as(
  Parser.seq(lit("<?"), subsetProcessingInstruction),
  skip,
);

const markupDecl: Parser.Parser<Decl> = Parser.alt(
  Parser.preceded(Parser.peek(lit("<!ENTITY")), Parser.cut(entityDecl)),
  Parser.preceded(Parser.peek(lit("<!ATTLIST")), Parser.cut(attlistDecl)),
  Parser.preceded(Parser.peek(lit("<!ELEMENT")), Parser.cut(elementDecl)),
  Parser.preceded(Parser.peek(lit("<!NOTATION")), Parser.cut(notationDecl)),
  Parser.preceded(Parser.peek(lit("<!--")), Parser.cut(commentDecl)),
  Parser.preceded(Parser.peek(lit("<?")), Parser.cut(piDecl)),
  Parser.preceded(
    lit("%"),
    Parser.cut(
      Parser.failMessage("a markup declaration (parameter entity references are not supported)"),
    ),
  ),
).pipe(Parser.expected("a markup declaration"));

/** The declarations of an internal subset, each read by `decl`. */
const subsetOf = (decl: Parser.Parser<Decl>): Parser.Parser<ReadonlyArray<Decl>> =>
  Parser.terminated(
    Parser.repeat(Parser.preceded(S0, decl)),
    Parser.seq(S0, Parser.eof.pipe(Parser.expected("a markup declaration"))),
  );

const internalSubset = subsetOf(markupDecl);

/** `PEReference ::= '%' Name ';'`, between declarations (§2.8). */
const peReference: Parser.Parser<Decl> = Parser.as(
  Parser.seq(
    lit("%"),
    Parser.cut(Parser.seq(Name.pipe(Parser.expected("a parameter entity name")), lit(";"))),
  ),
  skip,
);

/** An internal subset that is only checked: a parameter entity reference is well-formed, and passed over. */
const checkedSubset = subsetOf(Parser.alt(peReference, markupDecl));

/**
 * The entity and notation names an internal subset declares, in order, or
 * none if it doesn't parse. With namespace processing on, none may contain
 * a colon (Namespaces in XML 1.0 §7).
 */
export const declaredNames = (subset: string): ReadonlyArray<string> =>
  Result.match(Parser.parse(internalSubset, subset), {
    onFailure: () => [],
    onSuccess: Array.filterMap((decl) =>
      Predicate.isTagged(decl, "Entity") || Predicate.isTagged(decl, "Notation")
        ? Result.succeed(decl.name)
        : Result.failVoid,
    ),
  });

// -----------------------------------------------------------------------------
// The declarations
// -----------------------------------------------------------------------------

/** Why a declaration was rejected, at an offset in the internal subset. */
export interface DeclarationError {
  readonly offset: number;
  readonly expected: string;
}

const syntaxError = (error: ParseError.ParseError): DeclarationError => ({
  offset: error.offset,
  expected: Option.getOrElse(error.description, () =>
    Array.isReadonlyArrayNonEmpty(error.expected)
      ? error.expected.join(" or ")
      : "a markup declaration",
  ),
});

/**
 * An entity value (§2.3 P9): character references expanded, entity
 * references kept (§4.5). Every `&` must start a character reference or a
 * `&Name;` entity reference. A `%` is a parameter entity reference, which
 * may not occur inside a declaration in the internal subset (WFC: PEs in
 * Internal Subset). When recovering, a `&` that starts no valid
 * reference is kept as a literal `&`, as it would be in content.
 */
const entityValue = (raw: string, recover: boolean): string | ExpansionFailure =>
  raw.includes("%")
    ? { reason: "parameter entity references are not allowed in the internal subset" }
    : references(raw, recover);

/** Text with its character references expanded and its entity references kept, if each is one or the other. */
const references = (raw: string, recover: boolean): string | ExpansionFailure => {
  let bad = false;
  const malformed = (message: string): string => {
    if (recover) return `&amp;${message.slice(1)}`;
    bad = true;
    return message;
  };
  const value = raw.replace(/&([^;&]*);|&/g, (message, body: string | undefined) => {
    if (body === undefined) return malformed(message);
    if (body.startsWith("#")) return charRef(body) ?? malformed(message);
    return invalidNameAt(body) === -1 ? message : malformed(message);
  });
  return bad ? { reason: "invalid reference" } : value;
};

const badEntity = (name: string, reason: string): DeclarationError => ({
  offset: 0,
  expected: `a valid value for entity "${name}" (${reason})`,
});

const badDefault = (name: string, reason: string): DeclarationError => ({
  offset: 0,
  expected: `a valid default for attribute "${name}" (${reason})`,
});

/** Why a declaration that parsed is not well-formed, as far as its own text says. */
const checkDecl = (decl: Decl): DeclarationError | null => {
  if (Predicate.isTagged(decl, "Entity")) {
    const value = decl.value === null ? "" : entityValue(decl.value, false);
    return Predicate.isString(value) ? null : badEntity(decl.name, value.reason);
  }
  if (!Predicate.isTagged(decl, "Attlist")) return null;
  return Option.getOrNull(
    Array.findFirst(decl.attributes, (attribute) => {
      if (attribute.value === null) return Option.none();
      if (attribute.value.includes("<"))
        return Option.some(badDefault(attribute.name, '"<" is not allowed in attribute values'));
      const value = references(attribute.value, false);
      return Predicate.isString(value)
        ? Option.none()
        : Option.some(badDefault(attribute.name, value.reason));
    }),
  );
};

/**
 * Why an internal subset is not well-formed, for a parser that does not
 * interpret it (`dtd: "ignore"`). It checks what the subset's own text says:
 * entities are not expanded, so what only their replacement text would show
 * (an undeclared or recursive entity in an attribute default) is not found.
 */
export const checkSubset = (subset: string): DeclarationError | null =>
  Result.match(Parser.parse(checkedSubset, subset), {
    onFailure: syntaxError,
    onSuccess: (decls) =>
      Option.getOrNull(Array.findFirst(decls, (decl) => Option.fromNullishOr(checkDecl(decl)))),
  });

export class Dtd implements EntityResolver {
  /** Internal general entities: the literal value, with character references expanded. */
  private readonly entities = MutableHashMap.empty<string, string>();
  private readonly external = MutableHashSet.empty<string>();
  private readonly attlists = MutableHashMap.empty<
    string,
    MutableHashMap.MutableHashMap<string, AttributeDecl>
  >();
  private readonly markup = MutableHashMap.empty<string, boolean>();
  /** Replacement text added so far. */
  private expanded = 0;

  private readonly limits: Limits;
  /** Whether an entity value's malformed references are kept as text (see {@link entityValue}). */
  private readonly recover: boolean;

  constructor(limits: Limits, recover = false) {
    this.limits = limits;
    this.recover = recover;
  }

  /** Read an internal subset's declarations. */
  declare(subset: string): DeclarationError | null {
    const parsed = Parser.parse(internalSubset, subset);
    if (Result.isFailure(parsed)) return syntaxError(parsed.failure);
    // In order; the first rejected declaration stops the rest.
    return Option.getOrNull(
      Array.findFirst(parsed.success, (decl) => Option.fromNullishOr(this.declareOne(decl))),
    );
  }

  private declareOne(decl: Decl): DeclarationError | null {
    if (Predicate.isTagged(decl, "Entity")) return this.declareEntity(decl);
    if (Predicate.isTagged(decl, "Attlist")) return this.declareAttlist(decl);
    return null;
  }

  private declareEntity(decl: Extract<Decl, { _tag: "Entity" }>): DeclarationError | null {
    // Every entity value must be well-formed, whether or not it is ever used.
    const value = decl.value === null ? null : entityValue(decl.value, this.recover);
    if (value !== null && !Predicate.isString(value)) return badEntity(decl.name, value.reason);
    if (decl.parameter) return null;
    // The first declaration of an entity wins (§4.2); the predefined ones can't change.
    if (
      MutableHashMap.has(this.entities, decl.name) ||
      MutableHashSet.has(this.external, decl.name) ||
      decl.name in PREDEFINED
    )
      return null;
    if (value === null) {
      MutableHashSet.add(this.external, decl.name);
      return null;
    }
    MutableHashMap.set(this.entities, decl.name, value);
    return null;
  }

  private declareAttlist(decl: Extract<Decl, { _tag: "Attlist" }>): DeclarationError | null {
    const list = Option.getOrElse(MutableHashMap.get(this.attlists, decl.element), () => {
      const fresh = MutableHashMap.empty<string, AttributeDecl>();
      MutableHashMap.set(this.attlists, decl.element, fresh);
      return fresh;
    });
    return Option.getOrNull(
      Array.findFirst(decl.attributes, (attribute) => {
        // The first declaration of an attribute wins too, so a name already
        // declared is skipped before its default is expanded.
        if (MutableHashMap.has(list, attribute.name)) return Option.none();
        if (attribute.value === null) {
          MutableHashMap.set(list, attribute.name, {
            name: attribute.name,
            tokenized: attribute.tokenized,
            value: null,
            charge: 0,
          });
          return Option.none();
        }
        const before = this.spent;
        const expanded = this.expand(attribute.value, true, []);
        if (!Predicate.isString(expanded))
          return Option.some(badDefault(attribute.name, expanded.reason));
        MutableHashMap.set(list, attribute.name, {
          name: attribute.name,
          tokenized: attribute.tokenized,
          value: attribute.tokenized ? collapse(expanded) : expanded,
          charge: this.spent - before,
        });
        return Option.none();
      }),
    );
  }

  /**
   * Whether any general entity is declared (internal or external). Until
   * one is, no reference resolves through the DTD, so the lexer reads with
   * the grammars without one (see `Lexer`).
   */
  get declaresEntities(): boolean {
    return MutableHashMap.size(this.entities) > 0 || MutableHashSet.size(this.external) > 0;
  }

  /** Whether any `<!ATTLIST>` is declared: until one is, no start tag takes a default. */
  get declaresAttributes(): boolean {
    return MutableHashMap.size(this.attlists) > 0;
  }

  // EntityResolver ------------------------------------------------------------

  declares(name: string): boolean {
    return MutableHashMap.has(this.entities, name) || MutableHashSet.has(this.external, name);
  }

  resolve(name: string, inAttribute: boolean): string | ExpansionFailure {
    return this.expand(`&${name};`, inAttribute, []);
  }

  /** Whether the replacement text of `name` contains markup, directly or through the entities it references. */
  isMarkup(name: string, seen: ReadonlyArray<string> = []): boolean {
    const cached = MutableHashMap.get(this.markup, name);
    if (Option.isSome(cached)) return cached.value;
    const value = Option.getOrUndefined(MutableHashMap.get(this.entities, name));
    if (value === undefined || seen.includes(name)) return false;
    // Each referenced entity is walked only until one is found to hold markup.
    // Native array methods keep each level of this recursion to a few stack
    // frames: a chain of thousands of entities must reach its depth limit, not
    // overflow the stack.
    const next = [...seen, name];
    const result =
      value.includes("<") ||
      globalThis.Array.from(value.matchAll(/&([^#;&][^;&]*);/g)).some((match) =>
        this.isMarkup(match[1] ?? "", next),
      );
    // Memoized at every level, or a chain of entities that each reference the
    // next many times is exponential. A cycle only cuts the walk short:
    // expanding a cyclic entity is an error anyway.
    MutableHashMap.set(this.markup, name, result);
    return result;
  }

  /** The replacement text of `name`, checked and counted against the expansion budget. */
  replacement(name: string, stack: ReadonlyArray<string>): string | ExpansionFailure {
    if (MutableHashSet.has(this.external, name))
      return { reason: `external entity "${name}" is not supported` };
    const value = Option.getOrUndefined(MutableHashMap.get(this.entities, name));
    if (value === undefined) return { reason: "unknown entity" };
    if (stack.includes(name)) return { reason: `recursive entity "${name}"` };
    const depth = this.limits.maxEntityDepth;
    if (stack.length >= depth)
      return {
        reason: "entity references nested too deeply",
        limit: { name: "maxEntityDepth", max: depth },
      };
    return this.charge(value.length) ?? value;
  }

  /** Replacement text added so far. */
  get spent(): number {
    return this.expanded;
  }

  /** Count `count` characters of replacement text against the budget. */
  charge(count: number): ExpansionFailure | null {
    this.expanded += count;
    const max = this.limits.maxEntityExpansion;
    return this.expanded > max
      ? { reason: "entity expansion limit exceeded", limit: { name: "maxEntityExpansion", max } }
      : null;
  }

  /**
   * Expand the references in text, as content (markup is an error here: it is
   * expanded by the SAX layer) or as an attribute value (normalized, §3.3.3).
   */
  private expand(
    raw: string,
    inAttribute: boolean,
    stack: ReadonlyArray<string>,
  ): string | ExpansionFailure {
    // The text in order: runs without `&`, references up to the next `;`, and
    // a `&` with no `;` after it. The first failure stops the walk, so no
    // later reference is resolved (or charged against the budget).
    // (Native array methods: this recurses once per nesting level, and must
    // reach its depth limit rather than overflow the stack.)
    return globalThis.Array.from(raw.matchAll(/&[^;]*;|&|[^&]+/g)).reduce<
      string | ExpansionFailure
    >(
      (out, [segment]) =>
        Predicate.isString(out) ? this.expandSegment(out, segment, inAttribute, stack) : out,
      "",
    );
  }

  private expandSegment(
    out: string,
    segment: string,
    inAttribute: boolean,
    stack: ReadonlyArray<string>,
  ): string | ExpansionFailure {
    if (!segment.startsWith("&")) {
      if (segment.includes("<"))
        return {
          reason: inAttribute
            ? '"<" is not allowed in attribute values'
            : "entity replacement text contains markup",
        };
      return out + (inAttribute ? segment.replace(/[\t\n\r]/g, " ") : segment);
    }
    if (segment === "&") return { reason: "unterminated entity reference" };
    const body = segment.slice(1, -1);
    if (body.startsWith("#")) {
      const ch = charRef(body);
      return ch === null ? { reason: "invalid character reference" } : out + ch;
    }
    const predefined = PREDEFINED[body];
    if (predefined !== undefined) return out + predefined;
    const value = this.replacement(body, stack);
    if (!Predicate.isString(value)) return value;
    const inner = this.expand(value, inAttribute, [...stack, body]);
    return Predicate.isString(inner) ? out + inner : inner;
  }

  /** The attributes declared for an element, by name, in declaration order. */
  attributes(element: string): MutableHashMap.MutableHashMap<string, AttributeDecl> | undefined {
    return Option.getOrUndefined(MutableHashMap.get(this.attlists, element));
  }
}

/**
 * The DTD that the shared `dtd: "internal"` grammars consult. The grammars
 * are built once per entity table rather than once per document (building
 * and compiling them is most of the cost of parsing a small document), so
 * they refer to the document's {@link Dtd} through this slot, which the lexer
 * running them points at its own before each token. A grammar runs
 * synchronously and calls no other lexer, so the slot never changes during a
 * run, whichever documents are being parsed at once.
 */
export class DtdSlot implements EntityResolver {
  /** The DTD of the document being lexed (an empty one until a lexer sets it; afterwards, the last one set). */
  current: Dtd = new Dtd(resolveLimits(undefined));

  declares(name: string): boolean {
    return this.current.declares(name);
  }

  resolve(name: string, inAttribute: boolean): string | ExpansionFailure {
    return this.current.resolve(name, inAttribute);
  }

  /** Whether the replacement text of `name` contains markup (see {@link Dtd.isMarkup}). */
  isMarkup(name: string): boolean {
    return this.current.isMarkup(name);
  }
}
