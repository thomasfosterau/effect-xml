/**
 * High-level XML parsing API.
 *
 * Combines the streaming {@link Sax} tokenizer with the {@link TreeBuilder} to
 * offer one-call parsing of strings or streams into a typed {@link XmlDocument},
 * while still exposing the streaming primitives for large inputs.
 */
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { SaxError } from "../Error.ts";
import * as Sax from "../Sax.ts";
import { decodeChunks } from "../internal/tokenizer.ts";
import { buildChunks } from "../internal/xmlBuilder.ts";
import { build, type BuildOptions } from "./TreeBuilder.ts";
import type { XmlDocument, XmlNode } from "./Node.ts";
import { serializeSync } from "./Writer.ts";
import * as Result from "effect/Result";
import type { Limits } from "../Limits.ts";
import { withCurrentLimits } from "../internal/limits.ts";
import { traced } from "../internal/span.ts";

/**
 * Options for {@link parse}, {@link parseStream} and {@link events}: the tree-building options plus the SAX options that apply to XML.
 *
 * @since 0.1.0
 * @category options
 */
export interface ParseOptions extends BuildOptions {
  /** Named entity table override. */
  readonly entities?: Record<string, string>;
  /** Whitespace handling for text nodes (default `"preserve"`). */
  readonly whitespace?: "preserve" | "collapse";
  /** Drop whitespace-only text nodes (default `false`). */
  readonly dropWhitespaceOnlyText?: boolean;
  /** Resource limits; the ones left out keep their defaults (see {@link Limits}). */
  readonly limits?: Partial<Limits>;
  /** Interpret the DOCTYPE internal subset (see {@link Sax.SaxOptions.dtd}); default `"ignore"`. */
  readonly dtd?: "ignore" | "internal";
  /**
   * `parse` and `parseBytes`: with `false`, build the tree from a lenient
   * reading, as `Sax.forEach` reads (see `Sax.ForEachOptions.strict`), for
   * documents known to be well-formed: a well-formed document gives the same
   * tree, about twice as fast. If lenient reading fails, the document is read
   * strictly, so a failure is always the strict one. Default `true`.
   *
   * @since 0.1.0
   */
  readonly strict?: boolean;
}

const saxOptions = (options?: ParseOptions): Sax.SaxOptions => ({
  ...options,
  mode: "xml",
  recover: options?.recover === true,
});

/**
 * Parse a complete XML string into a typed document.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * const doc = Effect.runSync(Xml.parse(`<order id="7"><item>Widget</item></order>`))
 * console.log(doc.root.attribute("id")) // Option.some("7")
 * console.log(doc.root.textContent) // "Widget"
 * ```
 *
 * With `recover: true`, malformed XML is repaired rather than rejected: here
 * an unescaped `&`, an unquoted attribute and an unclosed element.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * const doc = Effect.runSync(Xml.parse(`<p class=note>AT&T <b>bold`, { recover: true }))
 * console.log(Xml.serializeDocument(doc)) // <p class="note">AT&amp;T <b>bold</b></p>
 * ```
 *
 * @since 0.1.0
 * @category parsing
 */
export const parse = (
  input: string,
  options?: ParseOptions,
): Effect.Effect<XmlDocument, SaxError> =>
  withCurrentLimits((limits) => {
    const under = { ...options, limits };
    return buildChunks(
      () => ({ chunks: [input] }),
      saxOptions(under),
      under,
      under.strict !== false,
    );
  }, options?.limits).pipe(traced("Xml.parse"));

/**
 * Parse a stream of XML chunks into a typed document. Chunks may split markup
 * at any byte boundary.
 *
 * @since 0.1.0
 * @category parsing
 */
export const parseStream =
  (options?: ParseOptions) =>
  <E, R>(input: Stream.Stream<string, E, R>): Effect.Effect<XmlDocument, SaxError | E, R> =>
    input.pipe(Sax.tokenize(saxOptions(options)), build(options ?? {}), traced("Xml.parseStream"));

/**
 * Options for byte input: the parse options plus an external encoding hint.
 *
 * @since 0.1.0
 * @category options
 */
export interface ParseBytesOptions extends ParseOptions {
  /**
   * An external encoding hint, such as the `charset` of a `Content-Type`. It
   * overrides the XML declaration, but not a byte order mark.
   */
  readonly encoding?: string;
}

const bytesOptions = (options?: ParseBytesOptions): Sax.SaxBytesOptions => ({
  ...options,
  mode: "xml",
});

/**
 * Parse an XML document from bytes, detecting its encoding (byte order mark,
 * then the XML declaration, then UTF-8; XML 1.0 Appendix F). Bytes that are
 * invalid in that encoding fail with `InvalidByteSequence`.
 *
 * @since 0.1.0
 * @category parsing
 */
export const parseBytes = (
  input: Uint8Array,
  options?: ParseBytesOptions,
): Effect.Effect<XmlDocument, SaxError> =>
  withCurrentLimits((limits) => {
    const under = { ...options, limits };
    return buildChunks(
      () => decodeChunks(input, Sax.decodeOptions(bytesOptions(under))),
      bytesOptions(under),
      under,
      under.strict !== false,
    );
  }, options?.limits).pipe(traced("Xml.parseBytes"));

/**
 * Parse a stream of XML bytes into a typed document, detecting the encoding.
 *
 * @since 0.1.0
 * @category parsing
 */
export const parseBytesStream =
  (options?: ParseBytesOptions) =>
  <E, R>(input: Stream.Stream<Uint8Array, E, R>): Effect.Effect<XmlDocument, SaxError | E, R> =>
    input.pipe(
      Sax.tokenizeBytes(bytesOptions(options)),
      build(options ?? {}),
      traced("Xml.parseBytesStream"),
    );

/**
 * The streaming SAX event view of an XML string — useful when you want events,
 * not a tree.
 *
 * @since 0.1.0
 * @category parsing
 */
export const events = (
  input: string,
  options?: ParseOptions,
): Stream.Stream<Sax.SaxEvent, SaxError> => Sax.tokenizeString(input, saxOptions(options));

/**
 * Serialize a node back to an XML string, writing names as their prefixes say
 * (the tree's own `xmlns` attributes declare its namespaces). It is always
 * well-formed: CDATA sections containing `]]>` are split, comments and PIs
 * that can't be written as they are are patched, and characters XML forbids
 * become U+FFFD. For namespace management, a choice of policy, pretty-printing
 * or streaming, use the `Writer` module.
 *
 * @since 0.1.0
 * @category serialization
 */
export const serialize = (node: XmlNode): string =>
  Result.getOrThrow(serializeSync(node, { namespaces: "asIs", invalid: "replace" }));

/**
 * Serialize a whole document, including its declaration and DOCTYPE (see {@link serialize}).
 *
 * @since 0.1.0
 * @category serialization
 */
export const serializeDocument = (doc: XmlDocument): string =>
  Result.getOrThrow(serializeSync(doc, { namespaces: "asIs", invalid: "replace" }));
