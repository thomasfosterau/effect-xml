/**
 * The XML writer: events (or a DOM) to well-formed XML, streaming.
 *
 * {@link write} turns a `Stream` of {@link WriterEvent}s into a `Stream` of
 * strings (or bytes, with {@link writeBytes}) in constant memory, so a very
 * large document (an XLSX sheet, say) can be generated row by row. It:
 *
 * - **manages namespaces**: names carry namespace URIs ({@link QName}), and
 *   the writer declares each binding where it is first needed (or on the root
 *   element, for the `prefixes` you supply), reuses bindings already in scope
 *   instead of redeclaring them, and emits declarations in a fixed order;
 * - **escapes correctly**: `&`, `<`, `>` in text; `&`, `<`, `"` and tab, CR,
 *   LF (as character references, so they survive attribute normalization) in
 *   attribute values; a CDATA section containing `]]>` is split in two;
 * - **checks what can't be escaped**: names (element, attribute, namespace
 *   prefix, PI target, DOCTYPE name) must be valid XML names, as well as
 *   characters XML 1.0 forbids, a comment containing `--` or ending in `-`, a PI
 *   containing `?>` or targeting `xml`. The `invalid` policy decides what to
 *   do with the rest: fail with a {@link SerializationError} (the default),
 *   strip, or replace (with U+FFFD, or spaces in comments and PIs). Names are
 *   never repaired — a repaired name is a different name — so they always
 *   fail. An `escape` hook can encode forbidden characters first, e.g. as
 *   OOXML's `_xHHHH_`.
 *
 * {@link serialize} does the same for a DOM node or document, declaring the
 * namespaces the tree uses on its root.
 */
import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Iterable from "effect/Iterable";
import * as Match from "effect/Match";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { isValidNCName, Namespaces, QName } from "../Name.ts";
import { invalidNameAt } from "../internal/names.ts";
import { quote } from "../internal/quote.ts";
import { byKey, byNamespaceThenLocal } from "../internal/order.ts";
import { isEnter, preorder } from "../internal/tree.ts";
import { XmlDocument, type XmlAttribute, type XmlElement, type XmlNode } from "./Node.ts";
import { maybe } from "../internal/optional.ts";

const isXmlDocument = Schema.is(XmlDocument);

// -----------------------------------------------------------------------------
// Events
// -----------------------------------------------------------------------------

/**
 * What the writer writes. Names are namespace-aware {@link QName}s.
 *
 * @since 0.1.0
 * @category models
 */
export type WriterEvent =
  | {
      readonly _tag: "StartElement";
      readonly name: QName;
      readonly attributes: ReadonlyArray<XmlAttribute>;
      /**
       * The element has text content, so pretty-printing must not add
       * whitespace inside it. (Set by {@link events}; when streaming, text in
       * an element turns indentation off from there on anyway.)
       */
      readonly inline?: boolean;
    }
  | { readonly _tag: "EndElement" }
  | { readonly _tag: "Text"; readonly data: string }
  | { readonly _tag: "CData"; readonly data: string }
  | { readonly _tag: "Comment"; readonly data: string }
  | { readonly _tag: "ProcessingInstruction"; readonly target: string; readonly data: string };

const toQName = (name: string | QName): QName => (P.isString(name) ? QName.fromRaw(name) : name);

/**
 * A start tag.
 *
 * @since 0.1.0
 * @category constructors
 */
export const start = (
  name: string | QName,
  attributes: ReadonlyArray<XmlAttribute> = [],
  inline?: boolean,
): WriterEvent => ({
  _tag: "StartElement",
  name: toQName(name),
  attributes,
  ...maybe("inline", inline),
});

/**
 * An end tag (for the innermost open element).
 *
 * @since 0.1.0
 * @category constructors
 */
export const end: WriterEvent = { _tag: "EndElement" };

/**
 * Character data.
 *
 * @since 0.1.0
 * @category constructors
 */
export const text = (data: string): WriterEvent => ({ _tag: "Text", data });

/**
 * A CDATA section.
 *
 * @since 0.1.0
 * @category constructors
 */
export const cdata = (data: string): WriterEvent => ({ _tag: "CData", data });

/**
 * A comment.
 *
 * @since 0.1.0
 * @category constructors
 */
export const comment = (data: string): WriterEvent => ({ _tag: "Comment", data });

/**
 * A processing instruction.
 *
 * @since 0.1.0
 * @category constructors
 */
export const processingInstruction = (target: string, data = ""): WriterEvent => ({
  _tag: "ProcessingInstruction",
  target,
  data,
});

const WriterEvent = Data.taggedEnum<WriterEvent>();
const matchWriterEvent = WriterEvent.$match;
const isStartEvent = WriterEvent.$is("StartElement");

const isElement = (node: XmlNode): node is XmlElement => P.isTagged(node, "XmlElement");

/** The event a node starts with (an element's start tag; all of a leaf). */
const eventOf = (node: XmlNode): WriterEvent =>
  Match.valueTags(node, {
    XmlElement: (e): WriterEvent => ({
      _tag: "StartElement",
      name: e.name,
      attributes: e.attributes,
      // Whitespace-only text is layout, which pretty-printing replaces.
      inline: e.children.some(
        (c) => P.isTagged(c, "XmlCData") || (P.isTagged(c, "XmlText") && /[^ \t\r\n]/.test(c.data)),
      ),
    }),
    XmlText: (t): WriterEvent => ({ _tag: "Text", data: t.data }),
    XmlCData: (t): WriterEvent => ({ _tag: "CData", data: t.data }),
    XmlComment: (c): WriterEvent => ({ _tag: "Comment", data: c.data }),
    XmlProcessingInstruction: (pi): WriterEvent => ({
      _tag: "ProcessingInstruction",
      target: pi.target,
      data: pi.data,
    }),
  });

/**
 * The events of a node (without recursion, so any depth is fine).
 *
 * @yields The node's writer events, in document order.
 * @since 0.1.0
 * @category conversions
 */
export function* events(node: XmlNode | XmlDocument): Generator<WriterEvent> {
  yield* Iterable.map(
    preorder(isXmlDocument(node) ? node.children : [node], (n) =>
      isElement(n) ? n.children : undefined,
    ),
    (step) => (isEnter(step) ? eventOf(step.node) : end),
  );
}

// -----------------------------------------------------------------------------
// Options and errors
// -----------------------------------------------------------------------------

/**
 * What can't be written as asked.
 *
 * @since 0.1.0
 * @category errors
 */
export class SerializationError extends Schema.TaggedError<
  SerializationError,
  { readonly brand: unique symbol }
>()("SerializationError", { reason: Schema.String }) {
  override get message(): string {
    return `Cannot serialize: ${this.reason}`;
  }
}

const isSerializationError = Schema.is(SerializationError);

/**
 * Options for the writer: declaration, encoding, indentation, handling of characters XML 1.0 forbids, and namespace management.
 *
 * @since 0.1.0
 * @category options
 */
export interface WriterOptions {
  /** Emit an XML declaration (default `false`), optionally with `standalone`. */
  readonly declaration?: boolean | { readonly standalone?: boolean };
  /** The encoding named in the declaration and used by {@link writeBytes} (default `"utf-8"`). */
  readonly encoding?: "utf-8" | "utf-16";
  /**
   * Pretty-print with this indentation (spaces, or the string itself).
   * Whitespace is never added inside elements with text content, or under
   * `xml:space="preserve"`; whitespace-only text is dropped elsewhere.
   */
  readonly indent?: number | string;
  /** Write empty elements as `<a/>` (default `true`), or `<a></a>`; or decide per element. */
  readonly selfClose?: boolean | ((name: QName) => boolean);
  /**
   * What to do with content XML can't represent (see the module docs). Default `"fail"`.
   * Names are not covered: an invalid element, attribute, namespace prefix,
   * PI target or DOCTYPE name always fails with a `SerializationError` —
   * `"strip"` and `"replace"` would produce a different name, which could
   * collide with another one.
   */
  readonly invalid?: "fail" | "strip" | "replace";
  /**
   * Encode a character XML 1.0 forbids, before `invalid` applies: return its
   * replacement (written as text, so escaped as usual), or `Option.none()`
   * to leave it to `invalid`. OOXML:
   * `(cp) => Option.some("_x" + cp.toString(16).toUpperCase().padStart(4, "0") + "_")`.
   */
  readonly escape?: (codePoint: number) => Option.Option<string>;
  /** Preferred prefixes (prefix → namespace URI), declared on the root element. */
  readonly prefixes?: Readonly<Record<string, string>>;
  /** Sort attributes by namespace URI and local name (default: as given). */
  readonly sortAttributes?: boolean;
  /**
   * `"manage"` (default) declares namespaces as described above. `"asIs"`
   * writes names as their prefixes say and adds no declarations, for trees
   * that already carry their `xmlns` attributes.
   */
  readonly namespaces?: "manage" | "asIs";
}

// -----------------------------------------------------------------------------
// Characters
// -----------------------------------------------------------------------------

// Characters XML 1.0 forbids (lone surrogates included, thanks to the `u` flag).
const INVALID = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const INVALID_ALL = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

const escapeTextChars = (s: string): string =>
  s.replace(/[&<>\r]/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&#xD;",
  );

const escapeAttributeChars = (s: string): string =>
  s.replace(/[&<>"\t\n\r]/g, (c) =>
    c === "&"
      ? "&amp;"
      : c === "<"
        ? "&lt;"
        : c === ">"
          ? "&gt;"
          : c === '"'
            ? "&quot;"
            : c === "\t"
              ? "&#x9;"
              : c === "\n"
                ? "&#xA;"
                : "&#xD;",
  );

/** Namespace bindings: prefix (`""` for the default namespace) to URI, in declaration order. */
type Bindings = R.ReadonlyRecord<string, string>;

// -----------------------------------------------------------------------------
// The writer
// -----------------------------------------------------------------------------

interface Frame {
  readonly name: string;
  /** Prefix → URI bindings in scope inside this element (`""`: the default namespace). */
  readonly scope: Bindings;
  /** No whitespace may be added inside (text content, or `xml:space="preserve"`). */
  inline: boolean;
  readonly preserve: boolean;
  hasChildren: boolean;
}

const INITIAL_SCOPE: Bindings = { xml: Namespaces.xml, "": "" };

/** The first character `chars` could not write, as `U+XXXX`; set from inside its replacer. */
interface FirstInvalid {
  failed: Option.Option<string>;
}

/** @internal The writer's state machine: one event in, some text out. */
export class XmlWriter {
  private readonly stack: Array<Frame> = [];
  /** A start tag waiting for `>` or `/>`, until we know whether the element is empty. */
  private pendingStart: Option.Option<QName> = Option.none();
  private started = false;
  private topLevelNodes = 0;
  private readonly indent: Option.Option<string>;
  private readonly invalid: "fail" | "strip" | "replace";

  private readonly options: WriterOptions;

  constructor(options: WriterOptions = {}) {
    this.options = options;
    const i = options.indent;
    this.indent = Option.map(Option.fromUndefinedOr(i), (n) => (P.isNumber(n) ? " ".repeat(n) : n));
    this.invalid = options.invalid ?? "fail";
  }

  private get scope(): Bindings {
    return this.stack.at(-1)?.scope ?? INITIAL_SCOPE;
  }

  // --- content ---------------------------------------------------------------

  /** Encode, strip or replace characters XML forbids; a `SerializationError` when the policy is to fail. */
  private chars(s: string, what: string): string | SerializationError {
    if (!INVALID.test(s)) return s;
    // A holder, not a `let`: the replacer sets it, and control-flow analysis
    // can't see an assignment made inside a callback, so it would keep a
    // `let` narrowed to its first value.
    const first: FirstInvalid = { failed: Option.none() };
    const escape = this.options.escape;
    const out = s.replace(INVALID_ALL, (c) => {
      // `c` is one matched character, so it has a code point.
      const cp = c.codePointAt(0) ?? 0;
      const escaped = escape === undefined ? Option.none() : escape(cp);
      if (Option.isSome(escaped)) return escaped.value;
      if (this.invalid === "strip") return "";
      if (this.invalid === "replace") return "�";
      if (Option.isNone(first.failed))
        first.failed = Option.some(`U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
      return c;
    });
    return Option.match(first.failed, {
      onNone: () => out,
      onSome: (failed) =>
        new SerializationError({
          reason: `${what} contains ${failed}, which XML 1.0 does not allow`,
        }),
    });
  }

  private text(data: string, attribute: boolean): string | SerializationError {
    const s = this.chars(data, attribute ? "an attribute value" : "text");
    if (!P.isString(s)) return s;
    return attribute ? escapeAttributeChars(s) : escapeTextChars(s);
  }

  /** Content that can't be escaped (comments, PIs): fail, or patch it up. */
  private unescapable(
    s: string,
    what: string,
    bad: RegExp,
    fix: (s: string) => string,
  ): string | SerializationError {
    const chars = this.chars(s, what);
    if (!P.isString(chars)) return chars;
    if (!bad.test(chars)) return chars;
    if (this.invalid === "fail")
      return new SerializationError({
        reason: `${what} contains ${quote(chars.match(bad)?.[0] ?? "")}`,
      });
    return fix(chars);
  }

  // --- layout ----------------------------------------------------------------

  /** Close a pending start tag, as `>` (the element has content). */
  private flush(): string {
    if (Option.isNone(this.pendingStart)) return "";
    this.pendingStart = Option.none();
    return ">";
  }

  /** Whitespace before a child node, when pretty-printing. */
  private newline(): string {
    const indent = this.indent;
    if (Option.isNone(indent)) return "";
    const parent = this.stack[this.stack.length - 1];
    if (parent === undefined) return this.started ? "\n" : "";
    if (parent.inline) return "";
    return "\n" + indent.value.repeat(this.stack.length);
  }

  private beforeNode(): string {
    let out = this.prolog();
    out += this.flush();
    out += this.newline();
    const parent = this.stack[this.stack.length - 1];
    if (parent !== undefined) parent.hasChildren = true;
    else this.topLevelNodes++;
    this.started = true;
    return out;
  }

  /** The XML declaration, before anything else. */
  private prolog(): string {
    if (this.started) return "";
    const d = this.options.declaration;
    if (d === undefined || d === false) return "";
    this.started = true;
    const encoding = this.options.encoding === "utf-16" ? "UTF-16" : "UTF-8";
    const standalone =
      P.isObjectOrArray(d) && d.standalone !== undefined
        ? ` standalone="${d.standalone ? "yes" : "no"}"`
        : "";
    return `<?xml version="1.0" encoding="${encoding}"${standalone}?>`;
  }

  // --- names -----------------------------------------------------------------

  /**
   * A name about to be written must be a valid XML `Name`. Unlike content,
   * a name is never repaired: the `invalid` policy only applies to characters
   * inside content.
   */
  private validName(s: string, what: string): string | SerializationError {
    return invalidNameAt(s) === -1
      ? s
      : new SerializationError({ reason: `${what} ${quote(s)} is not a valid XML name` });
  }

  /** Pick prefixes for an element and its attributes, adding the declarations needed. */
  private names(ev: Extract<WriterEvent, { _tag: "StartElement" }>):
    | {
        element: string;
        attributes: Array<readonly [string, string]>;
        decls: Bindings;
        scope: Bindings;
      }
    | SerializationError {
    let scope: Bindings = this.scope;
    let decls: Bindings = {};
    let prefixError: Option.Option<SerializationError> = Option.none();
    const declare = (prefix: string, uri: string) => {
      // The empty prefix is the default namespace, which is fine.
      if (prefix !== "" && !isValidNCName(prefix) && Option.isNone(prefixError))
        prefixError = Option.some(
          new SerializationError({
            reason: `the namespace prefix ${quote(prefix)} is not a valid XML NCName`,
          }),
        );
      if (Option.getOrUndefined(R.get(scope, prefix)) === uri) return;
      decls = R.set(decls, prefix, uri);
      scope = R.set(scope, prefix, uri);
    };
    // The first prefix (in declaration order) bound to `uri`.
    const prefixFor = (uri: string): Option.Option<string> =>
      Arr.findFirst(R.toEntries(scope), ([p, u]) =>
        u === uri && p !== "" ? Option.some(p) : Option.none(),
      );
    /** The prefix the element's own name uses: rebinding it would change the element's namespace. */
    let elementPrefix: Option.Option<string> = Option.none();
    /** A prefix to declare for `uri`: the one asked for, a preferred one, or a new `nsN`. */
    const fresh = (preferred: Option.Option<string>, uri: string): string => {
      const candidates = [
        ...Option.toArray(preferred),
        ...Arr.filterMap(R.toEntries(this.options.prefixes ?? {}), ([p, u]) =>
          u === uri ? Result.succeed(p) : Result.failVoid,
        ),
      ];
      const usable = Arr.findFirst(
        candidates,
        (p) =>
          p !== "" &&
          p !== "xml" &&
          p !== "xmlns" &&
          !Option.contains(elementPrefix, p) &&
          // A prefix this element already declared for something else is taken.
          !(R.has(decls, p) && Option.getOrUndefined(R.get(decls, p)) !== uri),
      );
      if (Option.isSome(usable)) return usable.value;
      // One of the first `size + 1` is free: there are only `size` bindings.
      return Option.getOrElse(
        Arr.findFirst(Arr.range(0, R.size(scope)), (i) => !R.has(scope, `ns${i}`)).pipe(
          Option.map((i) => `ns${i}`),
        ),
        () => `ns${R.size(scope)}`,
      );
    };

    // Declarations the input asks for (xmlns attributes), and the preferred
    // prefixes on the root element.
    const attributes = ev.attributes.filter((a) => {
      const isDeclaration =
        Option.contains(a.name.namespace, Namespaces.xmlns) ||
        a.name.qualified === "xmlns" ||
        Option.contains(a.name.prefix, "xmlns");
      if (isDeclaration) declare(a.name.qualified === "xmlns" ? "" : a.name.local, a.value);
      return !isDeclaration;
    });
    if (Arr.isReadonlyArrayEmpty(this.stack)) {
      Arr.sort(R.toEntries(this.options.prefixes ?? {}), byKey).forEach(([p, uri]) =>
        declare(p, uri),
      );
    }

    // The element's own name.
    const name = ev.name;
    const namespace = name.namespace;
    let element: string;
    if (Option.isNone(namespace)) {
      if (Option.isSome(name.prefix)) element = name.qualified; // an unresolved name: as written
      else {
        if (Option.getOrUndefined(R.get(scope, "")) !== "") declare("", "");
        element = name.local;
      }
    } else if (namespace.value === Namespaces.xml) {
      element = `xml:${name.local}`;
    } else if (
      Option.isSome(name.prefix) &&
      Option.getOrUndefined(R.get(scope, name.prefix.value)) === namespace.value
    ) {
      element = name.qualified;
    } else if (
      Option.isNone(name.prefix) &&
      Option.getOrUndefined(R.get(scope, "")) === namespace.value
    ) {
      element = name.local;
    } else {
      const existing = prefixFor(namespace.value);
      if (Option.isSome(existing)) element = `${existing.value}:${name.local}`;
      else if (Option.isNone(name.prefix) && !R.has(decls, "")) {
        declare("", namespace.value);
        element = name.local;
      } else {
        const p = fresh(name.prefix, namespace.value);
        declare(p, namespace.value);
        element = `${p}:${name.local}`;
      }
    }
    const colon = element.indexOf(":");
    elementPrefix = colon === -1 ? Option.none() : Option.some(element.slice(0, colon));

    // Attributes: unprefixed ones are in no namespace; others need a prefix.
    const sorted = this.options.sortAttributes
      ? Arr.sort(attributes, byNamespaceThenLocal)
      : attributes;
    const out: Array<readonly [string, string]> = [];
    const seen = MutableHashSet.empty<string>();
    let duplicate: Option.Option<SerializationError> = Option.none();
    sorted.every((a) => {
      const n = a.name;
      const ns = n.namespace;
      let qualified: string;
      if (Option.isNone(ns)) qualified = n.qualified;
      else if (ns.value === Namespaces.xml) qualified = `xml:${n.local}`;
      else if (
        Option.isSome(n.prefix) &&
        Option.getOrUndefined(R.get(scope, n.prefix.value)) === ns.value
      )
        qualified = n.qualified;
      else {
        const existing = prefixFor(ns.value);
        if (Option.isSome(existing)) qualified = `${existing.value}:${n.local}`;
        else {
          const p = fresh(n.prefix, ns.value);
          declare(p, ns.value);
          qualified = `${p}:${n.local}`;
        }
      }
      const key = Option.isNone(ns) ? qualified : `{${ns.value}}${n.local}`;
      if (MutableHashSet.has(seen, key)) {
        if (this.invalid === "fail")
          duplicate = Option.some(
            new SerializationError({ reason: `<${element}> has two ${qualified} attributes` }),
          );
        return Option.isNone(duplicate);
      }
      MutableHashSet.add(seen, key);
      out.push([qualified, a.value]);
      return true;
    });
    if (Option.isSome(prefixError)) return prefixError.value;
    if (Option.isSome(duplicate)) return duplicate.value;
    return { element, attributes: out, decls, scope };
  }

  // --- events ----------------------------------------------------------------

  write(ev: WriterEvent): string | SerializationError {
    return matchWriterEvent(ev, this.handlers);
  }

  /** What each event kind writes; built once per writer. */
  private readonly handlers = {
    StartElement: (ev: Extract<WriterEvent, { _tag: "StartElement" }>) => this.startElement(ev),
    EndElement: () => this.endElement(),
    Text: (ev: Extract<WriterEvent, { _tag: "Text" }>) => this.textNode(ev.data),
    CData: (ev: Extract<WriterEvent, { _tag: "CData" }>) => this.cdata(ev.data),
    Comment: (ev: Extract<WriterEvent, { _tag: "Comment" }>) => this.comment(ev.data),
    ProcessingInstruction: (ev: Extract<WriterEvent, { _tag: "ProcessingInstruction" }>) =>
      this.processingInstruction(ev.target, ev.data),
  };

  /** The attributes as they are, and their names as written (`namespaces: "asIs"`). */
  private attributesAsIs(
    element: string,
    attributes: ReadonlyArray<XmlAttribute>,
  ): string | SerializationError {
    const seen = MutableHashSet.empty<string>();
    return Arr.reduce(attributes, "", (out: string | SerializationError, a) => {
      if (!P.isString(out)) return out;
      const name = this.validName(a.name.qualified, "the attribute name");
      if (!P.isString(name)) return name;
      if (MutableHashSet.has(seen, a.name.qualified)) {
        return this.invalid === "fail"
          ? new SerializationError({
              reason: `<${element}> has two ${a.name.qualified} attributes`,
            })
          : out;
      }
      MutableHashSet.add(seen, a.name.qualified);
      const v = this.text(a.value, true);
      return P.isString(v) ? `${out} ${a.name.qualified}="${v}"` : v;
    });
  }

  /** The declarations (default namespace first, then by prefix) and attributes `names` chose. */
  private attributesManaged(names: {
    readonly attributes: ReadonlyArray<readonly [string, string]>;
    readonly decls: Bindings;
  }): string | SerializationError {
    const xmlns = Arr.sort(R.toEntries(names.decls), byKey)
      .map(([p, uri]) => ` ${p === "" ? "xmlns" : `xmlns:${p}`}="${escapeAttributeChars(uri)}"`)
      .join("");
    return Arr.reduce(names.attributes, xmlns, (out: string | SerializationError, [q, value]) => {
      if (!P.isString(out)) return out;
      const name = this.validName(q, "the attribute name");
      if (!P.isString(name)) return name;
      const v = this.text(value, true);
      return P.isString(v) ? `${out} ${q}="${v}"` : v;
    });
  }

  private startElement(
    ev: Extract<WriterEvent, { _tag: "StartElement" }>,
  ): string | SerializationError {
    const out = this.beforeNode();
    let element: string;
    let scope: Bindings;
    let attrs: string | SerializationError;
    if (this.options.namespaces === "asIs") {
      element = ev.name.qualified;
      scope = this.scope;
      attrs = this.attributesAsIs(element, ev.attributes);
    } else {
      const names = this.names(ev);
      if (isSerializationError(names)) return names;
      element = names.element;
      scope = names.scope;
      attrs = this.attributesManaged(names);
    }
    const elementName = this.validName(element, "the element name");
    if (!P.isString(elementName)) return elementName;
    if (!P.isString(attrs)) return attrs;
    const space = ev.attributes.find(
      (a) =>
        a.name.local === "space" &&
        (Option.contains(a.name.namespace, Namespaces.xml) ||
          Option.contains(a.name.prefix, "xml")),
    )?.value;
    const parent = this.stack.at(-1);
    const preserve =
      space === "preserve" ? true : space === "default" ? false : (parent?.preserve ?? false);
    this.stack.push({
      name: element,
      scope,
      inline: preserve || ev.inline === true,
      preserve,
      hasChildren: false,
    });
    this.pendingStart = Option.some(ev.name);
    return out + `<${element}${attrs}`;
  }

  private endElement(): string | SerializationError {
    const frame = this.stack.pop();
    if (frame === undefined)
      return new SerializationError({ reason: "an end tag with no open element" });
    if (Option.isSome(this.pendingStart)) {
      const name = this.pendingStart.value;
      this.pendingStart = Option.none();
      const sc = this.options.selfClose ?? true;
      return (P.isFunction(sc) ? sc(name) : sc) ? "/>" : `></${frame.name}>`;
    }
    const indent = this.indent;
    const nl =
      Option.isSome(indent) && frame.hasChildren && !frame.inline
        ? "\n" + indent.value.repeat(this.stack.length)
        : "";
    return `${nl}</${frame.name}>`;
  }

  private textNode(data: string): string | SerializationError {
    const parent = this.stack.at(-1);
    // Pretty-printing replaces whitespace-only text where it may add its own.
    if (
      Option.isSome(this.indent) &&
      (parent === undefined || !parent.inline) &&
      /^[ \t\r\n]*$/.test(data)
    )
      return "";
    if (data === "") return "";
    if (parent !== undefined) parent.inline = true;
    const t = this.text(data, false);
    if (!P.isString(t)) return t;
    return this.prolog() + this.flush() + t;
  }

  private cdata(content: string): string | SerializationError {
    const parent = this.stack.at(-1);
    if (parent !== undefined) parent.inline = true;
    const data = this.chars(content, "a CDATA section");
    if (!P.isString(data)) return data;
    // `]]>` can't occur inside a section, and a CR would be normalised to LF on
    // reparse: close the section before each and write the character as text.
    return (
      this.prolog() +
      this.flush() +
      `<![CDATA[${data.replaceAll("]]>", "]]]]><![CDATA[>").replaceAll("\r", "]]>&#xD;<![CDATA[")}]]>`
    );
  }

  private comment(content: string): string | SerializationError {
    const data = this.unescapable(content, "a comment", /--|-$/, (s) => {
      // A space between every two dashes, and after a trailing one.
      const out = s.replace(/-(?=-)/g, "- ");
      return out.endsWith("-") ? out + " " : out;
    });
    if (!P.isString(data)) return data;
    return this.beforeNode() + `<!--${data}-->`;
  }

  private processingInstruction(target: string, content: string): string | SerializationError {
    const targetName = this.validName(target, "the processing instruction target");
    if (!P.isString(targetName)) return targetName;
    if (/^xml$/i.test(target) && this.invalid === "fail") {
      return new SerializationError({
        reason: `the processing instruction target "${target}" is reserved`,
      });
    }
    const data = this.unescapable(content, "a processing instruction", /\?>/, (s) =>
      s.replaceAll("?>", "? >"),
    );
    if (!P.isString(data)) return data;
    return this.beforeNode() + `<?${target}${data === "" ? "" : " " + data}?>`;
  }

  /** Raw markup at the top level (a DOCTYPE), laid out like a node. */
  markup(s: string): string {
    return this.beforeNode() + s;
  }

  /** After the last event: everything must be closed. */
  end(): string | SerializationError {
    const open = this.stack.at(-1);
    if (open !== undefined) {
      return new SerializationError({ reason: `<${open.name}> was never closed` });
    }
    return this.prolog();
  }
}

// -----------------------------------------------------------------------------
// Streaming
// -----------------------------------------------------------------------------

const lift = (out: string | SerializationError) =>
  P.isString(out) ? Effect.succeed(out) : Effect.fail(out);

/**
 * Write a stream of events as a stream of XML text.
 *
 * @since 0.1.0
 * @category streaming
 */
export const write =
  (options?: WriterOptions) =>
  <E, R>(
    input: Stream.Stream<WriterEvent, E, R>,
  ): Stream.Stream<string, E | SerializationError, R> =>
    Stream.suspend(() => {
      const writer = new XmlWriter(options);
      const body = input.pipe(Stream.mapEffect((ev) => lift(writer.write(ev))));
      const tail = Stream.fromEffect(Effect.suspend(() => lift(writer.end())));
      return Stream.concat(body, tail).pipe(Stream.filter(Str.isNonEmpty));
    });

/**
 * Encode text as UTF-8, or as UTF-16LE with a byte order mark.
 *
 * @since 0.1.0
 * @category streaming
 */
export const encode =
  (encoding: "utf-8" | "utf-16" = "utf-8") =>
  <E, R>(input: Stream.Stream<string, E, R>): Stream.Stream<Uint8Array, E, R> =>
    Stream.suspend(() => {
      if (encoding === "utf-8") {
        const encoder = new TextEncoder();
        return input.pipe(Stream.map((s) => encoder.encode(s)));
      }
      let first = true;
      return input.pipe(
        Stream.map((s) => {
          const bom = first ? 1 : 0;
          first = false;
          const out = new Uint8Array((s.length + bom) * 2);
          const view = new DataView(out.buffer);
          if (bom) view.setUint16(0, 0xfeff, true);
          Array.from({ length: s.length }, (_, i) =>
            view.setUint16((i + bom) * 2, s.charCodeAt(i), true),
          );
          return out;
        }),
      );
    });

/**
 * Write a stream of events as bytes in `options.encoding` (default UTF-8).
 *
 * @since 0.1.0
 * @category streaming
 */
export const writeBytes =
  (options?: WriterOptions) =>
  <E, R>(
    input: Stream.Stream<WriterEvent, E, R>,
  ): Stream.Stream<Uint8Array, E | SerializationError, R> =>
    input.pipe(write(options), encode(options?.encoding));

// -----------------------------------------------------------------------------
// DOM
// -----------------------------------------------------------------------------

/** The `[prefix, namespace]` binding a name needs, if any (`xml:` and `xmlns:` need none). */
const prefixed = (n: QName): ReadonlyArray<readonly [string, string]> =>
  Option.isSome(n.prefix) &&
  Option.isSome(n.namespace) &&
  n.namespace.value !== Namespaces.xml &&
  n.namespace.value !== Namespaces.xmlns
    ? [[n.prefix.value, n.namespace.value]]
    : [];

/** The namespaces a tree uses with a prefix, keyed by prefix (the first URI seen wins). */
const usedPrefixes = (node: XmlNode | XmlDocument): Bindings => {
  const none: Bindings = {};
  return Iterable.reduce(events(node), none, (found, ev) =>
    !isStartEvent(ev)
      ? found
      : Arr.reduce(
          [...prefixed(ev.name), ...ev.attributes.flatMap((a) => prefixed(a.name))],
          found,
          (acc, [prefix, uri]) => (R.has(acc, prefix) ? acc : R.set(acc, prefix, uri)),
        ),
  );
};

/**
 * A DOCTYPE identifier (public or system) as a quoted literal: double
 * quotes, unless the value contains one — then single quotes. A value with
 * both cannot be quoted safely.
 */
const quotedIdentifier = (s: string, what: string): string | SerializationError => {
  if (!s.includes('"')) return `"${s}"`;
  if (!s.includes("'")) return `'${s}'`;
  return new SerializationError({
    reason: `${what} ${quote(s)} contains both " and ', so it cannot be quoted`,
  });
};

const doctypeOf = (doc: XmlDocument): string | SerializationError =>
  Option.match(doc.doctype, {
    onNone: () => "",
    onSome: (d) => {
      if (invalidNameAt(d.name) !== -1)
        return new SerializationError({
          reason: `the DOCTYPE name ${quote(d.name)} is not a valid XML name`,
        });
      let out = `<!DOCTYPE ${d.name}`;
      if (Option.isSome(d.publicId)) {
        const pub = quotedIdentifier(d.publicId.value, "the DOCTYPE public identifier");
        if (!P.isString(pub)) return pub;
        const sys = quotedIdentifier(
          Option.getOrElse(d.systemId, () => ""),
          "the DOCTYPE system identifier",
        );
        if (!P.isString(sys)) return sys;
        out += ` PUBLIC ${pub} ${sys}`;
      } else if (Option.isSome(d.systemId)) {
        const sys = quotedIdentifier(d.systemId.value, "the DOCTYPE system identifier");
        if (!P.isString(sys)) return sys;
        out += ` SYSTEM ${sys}`;
      }
      // The internal subset is markup by definition.
      if (Option.isSome(d.internalSubset)) out += ` [${d.internalSubset.value}]`;
      return out + ">";
    },
  });

/** The XML declaration a document was parsed with. */
const declarationOf = (doc: XmlDocument): string =>
  Option.match(doc.declaration, {
    onNone: () => "",
    onSome: (d) => {
      let out = `<?xml version="${d.version}"`;
      if (Option.isSome(d.encoding)) out += ` encoding="${d.encoding.value}"`;
      if (Option.isSome(d.standalone)) out += ` standalone="${d.standalone.value ? "yes" : "no"}"`;
      return out + "?>";
    },
  });

/** @internal Serialize synchronously. */
export const serializeSync = (
  node: XmlNode | XmlDocument,
  options: WriterOptions = {},
): Result.Result<string, SerializationError> => {
  const isDoc = isXmlDocument(node);
  const manage = (options.namespaces ?? "manage") === "manage";
  const writer = new XmlWriter(
    // The prefixes the tree uses are declared on its root.
    manage ? { ...options, prefixes: { ...usedPrefixes(node), ...options.prefixes } } : options,
  );
  // A document keeps its own declaration and DOCTYPE, unless told otherwise.
  const out = isDoc && options.declaration === undefined ? declarationOf(node) : "";
  const dt = isDoc ? doctypeOf(node) : "";
  if (!P.isString(dt)) return Result.fail(dt);
  let doctype = dt;
  if (out !== "") writer.markup("");
  const written = Iterable.reduce(events(node), out, (acc: string | SerializationError, ev) => {
    if (!P.isString(acc)) return acc;
    let prefix = "";
    if (doctype !== "" && isStartEvent(ev)) {
      // The DOCTYPE goes right before the root element.
      prefix = writer.markup(doctype);
      doctype = "";
    }
    const s = writer.write(ev);
    return P.isString(s) ? acc + prefix + s : s;
  });
  if (!P.isString(written)) return Result.fail(written);
  const tail = writer.end();
  if (!P.isString(tail)) return Result.fail(tail);
  return Result.succeed(written + tail);
};

/**
 * Serialize a node or a document, declaring the namespaces it uses on its root.
 *
 * @since 0.1.0
 * @category serialization
 */
export const serialize = (
  node: XmlNode | XmlDocument,
  options?: WriterOptions,
): Effect.Effect<string, SerializationError> =>
  Effect.suspend(() => Effect.fromResult(serializeSync(node, options)));
