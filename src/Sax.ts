/**
 * Streaming SAX interface. The guide (options, limits, encodings) is at
 * https://github.com/thomasfosterau/effect-xml/blob/trunk/docs/sax.md.
 *
 * `Sax` exposes the {@link Lexer} as composable Effect `Stream` pipelines that
 * turn a stream of input chunks into a stream of strongly-typed {@link SaxEvent}s.
 * Faults raised by the lexer surface as typed failures in the stream's error
 * channel ({@link SaxError}); nothing is thrown.
 *
 * The classic SAX "event handler" model maps onto `Stream.runForEach`; richer
 * processing uses the full `Stream` combinator library (filter, scan, grouped,
 * etc.). Tag/attribute names are branded ({@link TagName} / {@link AttrName}) so
 * an element name can never be confused with an arbitrary string.
 */
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { dual } from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import type { SaxError } from "./Error.ts";
import { forEachLeniently } from "./internal/lenient.ts";
import { decodeChunks, runChunks, Tokenizer } from "./internal/tokenizer.ts";
import { type EntityTable, xmlEntities } from "./internal/entities.ts";
import { htmlEntities } from "./internal/htmlEntities.ts";
import type { AttrName, TagName } from "./Name.ts";
import type { Position, Span } from "./Position.ts";
import { resolveLimits, type Limits } from "./Limits.ts";
import * as Encoding from "./Encoding.ts";
import { maybe } from "./internal/optional.ts";
import { withCurrentLimits, withCurrentLimitsStream } from "./internal/limits.ts";
import { traced, tracedStream } from "./internal/span.ts";

// -----------------------------------------------------------------------------
// Public event model
// -----------------------------------------------------------------------------

/**
 * A resolved attribute on a start tag.
 *
 * @since 0.1.0
 * @category models
 */
export interface Attribute {
  readonly name: AttrName;
  readonly value: string;
  readonly span: Span;
}

/**
 * The typed SAX event stream alphabet. Defined as a `Data.TaggedEnum`, so it
 * comes with value equality, exhaustive `$match`, and `$is` guards for free.
 *
 * @since 0.1.0
 * @category models
 */
export type SaxEvent = Data.TaggedEnum<{
  StartElement: {
    readonly name: TagName;
    readonly attributes: ReadonlyArray<Attribute>;
    readonly selfClosing: boolean;
    readonly span: Span;
  };
  EndElement: { readonly name: TagName; readonly span: Span };
  Text: { readonly data: string; readonly span: Span };
  CData: { readonly data: string; readonly span: Span };
  Comment: { readonly data: string; readonly span: Span };
  ProcessingInstruction: {
    readonly target: string;
    readonly data: string;
    readonly span: Span;
  };
  Doctype: {
    readonly name: string;
    readonly publicId: Option.Option<string>;
    readonly systemId: Option.Option<string>;
    readonly internalSubset: Option.Option<string>;
    /**
     * The WHATWG tokenizer's force-quirks flag (HTML mode): set by a DOCTYPE
     * without a name, a bogus one, a missing or unterminated identifier, or
     * one cut short by the end of input. Always `false` in XML mode.
     */
    readonly forceQuirks: boolean;
    readonly span: Span;
  };
  XmlDeclaration: {
    readonly version: string;
    readonly encoding: Option.Option<string>;
    readonly standalone: Option.Option<boolean>;
    readonly span: Span;
  };
}>;

/**
 * Constructors and matchers for {@link SaxEvent}.
 *
 * @since 0.1.0
 * @category models
 */
export const SaxEvent = Data.taggedEnum<SaxEvent>();

// Convenient narrowing guards (re-exported from the tagged enum).

/**
 * Is this event a `StartElement`?
 *
 * @since 0.1.0
 * @category guards
 */
export const isStartElement = SaxEvent.$is("StartElement");

/**
 * Is this event an `EndElement`?
 *
 * @since 0.1.0
 * @category guards
 */
export const isEndElement = SaxEvent.$is("EndElement");

/**
 * Is this event a `Text` run?
 *
 * @since 0.1.0
 * @category guards
 */
export const isText = SaxEvent.$is("Text");

/**
 * Is this event a `Comment`?
 *
 * @since 0.1.0
 * @category guards
 */
export const isComment = SaxEvent.$is("Comment");

/**
 * Is this event a `CData` section?
 *
 * @since 0.1.0
 * @category guards
 */
export const isCData = SaxEvent.$is("CData");

/**
 * Is this event a `ProcessingInstruction`?
 *
 * @since 0.1.0
 * @category guards
 */
export const isProcessingInstruction = SaxEvent.$is("ProcessingInstruction");

/**
 * Is this event a `Doctype`?
 *
 * @since 0.1.0
 * @category guards
 */
export const isDoctype = SaxEvent.$is("Doctype");

/**
 * Is this event an `XmlDeclaration`?
 *
 * @since 0.1.0
 * @category guards
 */
export const isXmlDeclaration = SaxEvent.$is("XmlDeclaration");

// -----------------------------------------------------------------------------
// Options
// -----------------------------------------------------------------------------

/**
 * Options for {@link tokenize} and the parsers built on it.
 *
 * @since 0.1.0
 * @category options
 */
export interface SaxOptions {
  /**
   * `"xml"` (default) is strict: unknown entities and malformed markup become
   * typed failures. `"html"` is lenient and recovers, and switches the tokenizer
   * into raw-text mode inside `<script>`/`<style>` and rcdata inside
   * `<title>`/`<textarea>`.
   */
  readonly mode?: "xml" | "html";
  /** Named entity table. Defaults to the XML predefined set (or the HTML subset in html mode). */
  readonly entities?: Record<string, string>;
  /** How to treat whitespace in text nodes. */
  readonly whitespace?: "preserve" | "collapse";
  /** Drop `Text` events that contain only whitespace (after the whitespace policy). */
  readonly dropWhitespaceOnlyText?: boolean;
  /** Resource limits; the ones left out keep their defaults (see {@link Limits}). */
  readonly limits?: Partial<Limits>;
  /**
   * What to do with a DOCTYPE internal subset (XML only). `"ignore"` (the
   * default) checks that it is well-formed and otherwise reads past it, so a
   * reference to an entity it declares fails. `"internal"` interprets it: internal general
   * entities are expanded (markup included), within `limits.maxEntityExpansion`
   * and `limits.maxEntityDepth`, and `<!ATTLIST>` defaults are applied.
   * External and parameter entities are never fetched; referring to one is
   * an error. Until a DOCTYPE declares a general entity, `"internal"` reads
   * as fast as `"ignore"`: a document without one costs nothing more.
   */
  readonly dtd?: "ignore" | "internal";
  /**
   * HTML only: the scripting flag (default `false`). When set, `<noscript>`
   * content is raw text, as a browser with scripting enabled reads it.
   */
  readonly scripting?: boolean;
  /**
   * Whether events carry their positions (default `true`). With `false`,
   * every event's (and attribute's) `span` is the origin, and tokenizing is
   * about a third faster; failures still carry where they happened, a
   * resource limit the start of the token that broke it. For consumers that
   * never read spans.
   *
   * @since 0.1.0
   */
  readonly positions?: boolean;
  /**
   * Read malformed XML the way XML5 does instead of failing on it (default
   * `false`).
   *
   * In XML mode, where the strict reading fails:
   *
   * - a `<` that opens no markup (one not followed by a name, `/`, `!` or
   *   `?`, as in `a < b`) is text;
   * - an `&` that starts no well-formed reference (`AT&T`, `&#xZZ;`, `&;`),
   *   or a reference to an entity nobody declared (`&nbsp;`), is text, as
   *   written: HTML's named references are not expanded;
   * - in a start tag, an unquoted attribute value runs to whitespace or `>`
   *   (`<a href=x.html>`), a valueless attribute has the value `""`, `<` and
   *   `&` in a value are as in text, attributes need no whitespace between
   *   them, a stray `/` is ignored, and an attribute whose name is not an XML
   *   `Name` is dropped;
   * - in an end tag, anything between the name and the `>` is ignored; `</`
   *   followed by anything but a name is a comment up to the next `>` (a
   *   bogus comment, as in XML5 and HTML), `</>` ends the innermost open
   *   element (an `EndElement` with its name; dropped if none is open), and a
   *   `</` that ends the input is text;
   * - a comment may contain `--` and ends at `-->` or `--!>`, as in HTML; a
   *   DOCTYPE XML can't read (`<!doctype html>`) is read as HTML reads it;
   *   `<?` without a `Name` target is a comment up to the next `>`;
   * - markup the input ends inside of: a start or end tag is dropped, and a
   *   comment, CDATA section or processing instruction keeps what it has;
   * - `<!` that starts no comment, CDATA section or DOCTYPE is a comment up
   *   to the next `>`;
   * - `]]>` in text is text;
   * - references and CDATA sections outside the root element are read (the
   *   tree builder, with its own `recover`, puts them in the root); an XML
   *   declaration anywhere but at the very start, and a second DOCTYPE or
   *   one after the root element's start, are dropped.
   *
   * A document strict XML reads is read the same. Characters XML does not
   * allow still fail, as written or as a well-formed character reference
   * (`&#0;`), and so do resource limits, encoding errors and malformed
   * declarations in a DTD. A recovery is silent: nothing reports it. Ignored in HTML
   * mode, which always recovers.
   *
   * @since 0.2.0
   */
  readonly recover?: boolean;
}

/** @internal */
export interface ResolvedOptions {
  readonly mode: "xml" | "html";
  readonly entities: Record<string, string>;
  readonly whitespace: "preserve" | "collapse";
  readonly dropWhitespaceOnlyText: boolean;
  readonly limits: Limits;
  readonly dtd: "ignore" | "internal";
  readonly scripting: boolean;
  readonly positions: boolean;
  readonly recover: boolean;
}

/** The shared option resolution; `defaultEntities` is the mode's default entity table. */
const resolveWith = (defaultEntities: EntityTable, options: SaxOptions = {}): ResolvedOptions => {
  const mode = options.mode ?? "xml";
  return {
    mode,
    entities: options.entities ?? defaultEntities,
    whitespace: options.whitespace ?? "preserve",
    dropWhitespaceOnlyText: options.dropWhitespaceOnlyText ?? false,
    limits: resolveLimits(options.limits),
    dtd: options.dtd ?? "ignore",
    scripting: options.scripting ?? false,
    positions: options.positions ?? true,
    recover: mode === "xml" && options.recover === true,
  };
};

/** @internal */
export const resolveSaxOptions = (options?: SaxOptions): ResolvedOptions =>
  resolveWith(options?.mode === "html" ? htmlEntities : xmlEntities, options);

/** @internal XML always: mode is `"xml"` and the default entity table is {@link xmlEntities}. */
export const resolveXmlOptions = (options: SaxOptions = {}): ResolvedOptions =>
  resolveWith(xmlEntities, { ...options, mode: "xml" });

// -----------------------------------------------------------------------------
// Streaming API
// -----------------------------------------------------------------------------

/** The most events {@link tokenize} emits in one stream chunk. */
const BATCH = 1024;

/**
 * The core combinator: turn a stream of input chunks into a stream of SAX
 * events. Chunks may split markup arbitrarily — the lexer state is preserved
 * across them.
 *
 * @example
 * ```ts
 * import { Stream } from "effect"
 * import { Sax } from "@thomasfosterau/effect-xml"
 *
 * Stream.fromIterable(["<roo", "t>hi</root>"]).pipe(Sax.tokenize())
 * ```
 *
 * @since 0.1.0
 * @category tokenizing
 */
export const tokenize =
  (options?: SaxOptions) =>
  <E, R>(input: Stream.Stream<string, E, R>): Stream.Stream<SaxEvent, SaxError | E, R> =>
    withCurrentLimitsStream(
      (limits) => tokenizeUnder({ ...options, limits }, input),
      options?.limits,
    ).pipe(tracedStream("Sax.tokenize"));

/** {@link tokenize}, under the limits `options` give. */
const tokenizeUnder = <E, R>(
  options: SaxOptions,
  input: Stream.Stream<string, E, R>,
): Stream.Stream<SaxEvent, SaxError | E, R> => {
  const opts = resolveSaxOptions(options);
  return Stream.suspend(() => {
    const tokenizer = new Tokenizer(opts);
    // The events are emitted in batches of at most `BATCH`, read only as the
    // stream is pulled: a large chunk never has all its events in memory at
    // once, and each batch can be dropped before the next is built.
    // Filled in place, and each batch copied out at its exact length: a
    // batch grown a push at a time is copied as it grows.
    const events: Array<SaxEvent> = [];
    let count = 0;
    const keep = (ev: SaxEvent): boolean => {
      events[count++] = ev;
      return true;
    };
    const full = (): boolean => count >= BATCH;
    /**
     * The events of the input written so far, then the fault if there is
     * one: once the input has ended, or else when the token the lexer is
     * still waiting on is already too long.
     */
    const lexed = (): Stream.Stream<SaxEvent, SaxError> =>
      Stream.fromPull(
        Effect.sync(() => {
          let dry = false;
          return Effect.suspend(
            (): Effect.Effect<Array.NonEmptyReadonlyArray<SaxEvent>, SaxError | Cause.Done> => {
              if (tokenizer.fault === undefined && !dry) {
                count = 0;
                dry = tokenizer.run(keep, full);
                const batch = events.slice(0, count);
                if (Array.isArrayNonEmpty(batch)) return Effect.succeed(batch);
              }
              const fault = tokenizer.fault;
              return fault === undefined ? Cause.done() : Effect.fail(fault);
            },
          );
        }),
      );
    const write = (chunk: string): Stream.Stream<SaxEvent, SaxError> => {
      const over = tokenizer.write(chunk);
      return over === undefined ? lexed() : Stream.fail(over);
    };
    const body = input.pipe(Stream.flatMap(write));
    const tail = Stream.suspend(() => {
      tokenizer.close();
      return lexed();
    });
    return Stream.concat(body, tail);
  });
};

/**
 * @internal The events of `chunks` (or the failure), as {@link tokenize}
 * streams them, but with `dtd: "internal"` read by the DTD-aware grammars
 * from the first token, whatever the DOCTYPE declares. The reference the
 * differential tests hold the faster reading to; not for use outside them.
 */
export const tokenizeEagerly = (
  chunks: ReadonlyArray<string>,
  options?: SaxOptions,
): Result.Result<ReadonlyArray<SaxEvent>, SaxError> => {
  const tokenizer = new Tokenizer(resolveSaxOptions(options), false, true);
  const events: Array<SaxEvent> = [];
  const keep = (ev: SaxEvent): boolean => {
    events.push(ev);
    return true;
  };
  const early = Array.findFirst(chunks, (chunk): Option.Option<SaxError> => {
    const over = tokenizer.write(chunk);
    if (over !== undefined) return Option.some(over);
    tokenizer.run(keep);
    return Option.fromUndefinedOr(tokenizer.fault);
  });
  if (Option.isSome(early)) return Result.fail(early.value);
  tokenizer.close();
  tokenizer.run(keep);
  return tokenizer.fault === undefined ? Result.succeed(events) : Result.fail(tokenizer.fault);
};

/**
 * Options for byte input: the SAX options plus an external encoding hint.
 *
 * @since 0.1.0
 * @category options
 */
export interface SaxBytesOptions extends SaxOptions {
  /**
   * An external encoding hint, such as the `charset` of a `Content-Type`. It
   * overrides the document's own declaration (or `<meta charset>`), but not a
   * byte order mark.
   */
  readonly encoding?: string;
}

/** @internal The decoding options that match a set of SAX options. */
export const decodeOptions = (options?: SaxBytesOptions): Encoding.DecodeOptions => ({
  mode: options?.mode ?? "xml",
  maxTotalBytes: resolveLimits(options?.limits).maxTotalBytes,
  ...maybe("encoding", options?.encoding),
});

/**
 * Turn a stream of bytes into a stream of SAX events. The encoding is detected
 * from the input (see {@link Encoding.sniffXml} and {@link Encoding.sniffHtml}),
 * and chunks may split multi-byte sequences anywhere.
 *
 * @since 0.1.0
 * @category tokenizing
 */
export const tokenizeBytes =
  (options?: SaxBytesOptions) =>
  <E, R>(input: Stream.Stream<Uint8Array, E, R>): Stream.Stream<SaxEvent, SaxError | E, R> =>
    withCurrentLimitsStream((limits) => {
      const under = { ...options, limits };
      return input.pipe(Encoding.decode(decodeOptions(under)), tokenize(under));
    }, options?.limits).pipe(tracedStream("Sax.tokenizeBytes"));

/**
 * @internal Tokenize a complete byte array, as {@link tokenizeBytes} does a
 * stream of that one chunk, but decoding it up front rather than through a
 * decoding stream: the same decoder calls and the same text chunks, without
 * a stream stage per document (a third of the cost of a small one).
 */
export const tokenizeByteArray = (
  input: Uint8Array,
  options?: SaxBytesOptions,
): Stream.Stream<SaxEvent, SaxError> =>
  withCurrentLimitsStream((limits) => {
    const under = { ...options, limits };
    const decoder = new Encoding.ByteDecoder(decodeOptions(under));
    const first = decoder.write(input);
    if (!Predicate.isString(first)) return Stream.fail(first);
    const rest = decoder.end();
    // `decode` drops empty chunks; the end of the input may fail after the text.
    const text = Stream.fromIterable(first === "" ? [] : [first]);
    const chunks = Predicate.isString(rest)
      ? Stream.concat(text, Stream.fromIterable(rest === "" ? [] : [rest]))
      : Stream.concat(text, Stream.fail(rest));
    return chunks.pipe(tokenize(under));
  }, options?.limits);

/**
 * Tokenize a complete in-memory string into a stream of SAX events.
 *
 * @since 0.1.0
 * @category tokenizing
 */
export const tokenizeString = (
  input: string,
  options?: SaxOptions,
): Stream.Stream<SaxEvent, SaxError> => Stream.make(input).pipe(tokenize(options));

/**
 * Hand every event of a complete document to `transform`, in order, synchronously:
 * the classic SAX handler, without a stream. Bytes are decoded as
 * {@link tokenizeBytes} decodes them. The events are `transform`'s to keep. The
 * effect fails with the first failure; `transform` has had every event before it.
 * The fastest way to read a document in memory, especially with
 * `positions: false`.
 *
 * `transform`'s second argument, `position`, is where the event starts: made when
 * called, for the event being handed over, so it costs nothing while unused.
 * With `positions: false` it locates events without a span each, as a
 * classic SAX parser reports its current position. It is the event's
 * `span.start` (when events have positions), and only valid during the call
 * it is passed to.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Sax } from "@thomasfosterau/effect-xml"
 *
 * let elements = 0
 * Effect.runSync(
 *   Sax.forEach("<a><b/><b/></a>", (event) => {
 *     if (Sax.isStartElement(event)) elements++
 *   }),
 * )
 * console.log(elements) // 3
 * ```
 *
 * @since 0.1.0
 * @category tokenizing
 */
export const forEach = (
  input: string | Uint8Array,
  transform: (event: SaxEvent, position: () => Position) => void,
  options?: ForEachOptions,
): Effect.Effect<void, SaxError> =>
  withCurrentLimits((limits) => {
    const under = { ...options, limits };
    const chunks = Predicate.isString(input)
      ? { chunks: [input] }
      : decodeChunks(input, decodeOptions(under));
    const opts = resolveSaxOptions(under);
    const lenient =
      options?.strict === false && opts.mode === "xml" && opts.dtd === "ignore" && !opts.recover;
    const failure = lenient
      ? (chunks.failure ?? forEachLeniently(chunks.chunks.join(""), transform, opts))
      : runChunks(chunks, opts, (ev, position) => {
          transform(ev, position);
          return null;
        });
    return failure === null ? Effect.void : Effect.fail(failure);
  }, options?.limits).pipe(traced("Sax.forEach"));

/**
 * Options for {@link forEach}: the SAX options for bytes, and whether to read
 * strictly.
 *
 * @since 0.1.0
 * @category options
 */
export interface ForEachOptions extends SaxBytesOptions {
  /**
   * With `false`, read XML leniently: about twice as fast, for documents
   * known to be well-formed. A well-formed document gives the same events
   * (without positions); a malformed one may be read rather than rejected.
   * Names are not checked, nor are duplicate attributes or characters XML
   * forbids; an unknown or malformed reference is left as written; of the
   * resource limits only `maxTotalBytes` and `maxDepth` apply; markup that
   * cannot be read at all (a tag without its `>`) still fails. Applies to
   * XML without `dtd: "internal"` or `recover`; otherwise reading is strict
   * (or recovering). Default `true`.
   */
  readonly strict?: boolean;
}

/**
 * Collect every SAX event into an array (convenient for tests and small inputs).
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Sax } from "@thomasfosterau/effect-xml"
 *
 * const events = Effect.runSync(Sax.collect("<a>hi</a>"))
 * console.log(events.map((e) => e._tag)) // ["StartElement", "Text", "EndElement"]
 * ```
 *
 * @since 0.1.0
 * @category tokenizing
 */
export const collect = (
  input: string,
  options?: SaxOptions,
): Effect.Effect<ReadonlyArray<SaxEvent>, SaxError> =>
  tokenizeString(input, options).pipe(
    Stream.runCollect,
    Effect.map((coefficients) => Array.fromIterable(coefficients)),
  );

// -----------------------------------------------------------------------------
// Stream selectors
// -----------------------------------------------------------------------------

/**
 * Keep only `StartElement` events.
 *
 * @since 0.1.0
 * @category selectors
 */
export const startElements = <E, R>(self: Stream.Stream<SaxEvent, E, R>) =>
  Stream.filter(self, isStartElement);

/**
 * Keep only `EndElement` events.
 *
 * @since 0.1.0
 * @category selectors
 */
export const endElements = <E, R>(self: Stream.Stream<SaxEvent, E, R>) =>
  Stream.filter(self, isEndElement);

/**
 * Keep only `Text` events.
 *
 * @since 0.1.0
 * @category selectors
 */
export const texts = <E, R>(self: Stream.Stream<SaxEvent, E, R>) => Stream.filter(self, isText);

/**
 * Keep only start/end events whose name matches `name`. Data-first
 * (`Sax.named(events, "row")`) or data-last (`events.pipe(Sax.named("row"))`).
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import * as Stream from "effect/Stream"
 * import { Sax } from "@thomasfosterau/effect-xml"
 *
 * const rows = Stream.make(`<sheet><row r="1"/><row r="2"/></sheet>`).pipe(
 *   Sax.tokenize(),
 *   Sax.named("row"),
 *   Stream.runCollect,
 * )
 * console.log(Effect.runSync(rows).length) // 2
 * ```
 *
 * @since 0.1.0
 * @category selectors
 */
export const named: {
  (
    name: string,
  ): <E, R>(
    self: Stream.Stream<SaxEvent, E, R>,
  ) => Stream.Stream<Extract<SaxEvent, { name: TagName }>, E, R>;
  <E, R>(
    self: Stream.Stream<SaxEvent, E, R>,
    name: string,
  ): Stream.Stream<Extract<SaxEvent, { name: TagName }>, E, R>;
} = dual(
  2,
  <E, R>(
    self: Stream.Stream<SaxEvent, E, R>,
    name: string,
  ): Stream.Stream<Extract<SaxEvent, { name: TagName }>, E, R> =>
    Stream.filter(
      self,
      (ev): ev is Extract<SaxEvent, { name: TagName }> =>
        (isStartElement(ev) || isEndElement(ev)) && ev.name === name,
    ),
);

/**
 * Select the subtrees matching a path, each built into an element while the
 * rest of the document streams past (see `Xml/Select.ts`).
 *
 * @since 0.1.0
 * @category selectors
 */
export * from "./Xml/Select.ts";

// -----------------------------------------------------------------------------
// Attribute helpers
// -----------------------------------------------------------------------------

/**
 * Look up an attribute value by name on a start element. Data-first
 * (`Sax.getAttribute(start, "r")`) or data-last (`pipe(start, Sax.getAttribute("r"))`).
 *
 * @since 0.1.0
 * @category attributes
 */
export const getAttribute: {
  (name: string): (element: Extract<SaxEvent, { _tag: "StartElement" }>) => Option.Option<string>;
  (element: Extract<SaxEvent, { _tag: "StartElement" }>, name: string): Option.Option<string>;
} = dual(
  2,
  (element: Extract<SaxEvent, { _tag: "StartElement" }>, name: string): Option.Option<string> =>
    Option.map(
      Array.findFirst(element.attributes, (attribute) => attribute.name === name),
      (attribute) => attribute.value,
    ),
);
