/**
 * `@thomasfosterau/effect-xml`: type-safe, streaming XML & HTML parsing for the Effect ecosystem.
 *
 * Three layers, smallest to largest:
 *   - {@link Sax}  — a true incremental, chunk-boundary-safe SAX event stream.
 *   - {@link Xml}  — a typed, Schema-backed DOM with namespace-aware tree building.
 *   - {@link Html} — lenient html5ever-style tokenization plus WHATWG tree
 *                    construction (`Html.parseDocument`) and a fragment builder.
 *
 * Shared vocabulary is in three more namespaces: {@link Name} (branded
 * names, `QName`), {@link Position} (positions and spans) and
 * {@link XmlError} (the tagged errors and the `SaxError` union).
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Xml } from "@thomasfosterau/effect-xml"
 *
 * const program = Xml.parse("<a x='1'>hi</a>").pipe(
 *   Effect.map((doc) => doc.root.attribute("x"))
 * )
 *
 * console.log(Effect.runSync(program)) // Option.some("1")
 * ```
 *
 * @since 0.1.0
 */

/**
 * The streaming SAX layer: chunked input to a `Stream` of typed events.
 *
 * @since 0.1.0
 * @category modules
 */
export * as Sax from "./Sax.ts";

/**
 * The typed, Schema-backed XML DOM and its parsers.
 *
 * @since 0.1.0
 * @category modules
 */
export * as Xml from "./Xml/index.ts";

/**
 * Lenient HTML tokenization, WHATWG tree construction and the fragment builder.
 *
 * @since 0.1.0
 * @category modules
 */
export * as Html from "./Html/index.ts";
/**
 * XML Schema: compile schemas, then validate and parse documents into typed values.
 *
 * @since 0.1.0
 * @category modules
 */
export * as Xsd from "./Xsd/index.ts";
/**
 * The XQuery and XPath Data Model (XDM 3.1) and the XQuery / XPath error.
 *
 * @since 0.1.0
 * @category modules
 */
export * as XQuery from "./XQuery/index.ts";
/**
 * Encoding detection (XML Appendix F and WHATWG sniffing) and byte decoding.
 *
 * @since 0.1.0
 * @category modules
 */
export * as Encoding from "./Encoding.ts";
/**
 * The resource limits every parser enforces, and their defaults.
 *
 * @since 0.1.0
 * @category modules
 */
export * as Limits from "./Limits.ts";

/**
 * The tagged parse errors and the `SaxError` union.
 *
 * @since 0.4.0
 * @category modules
 */
export * as XmlError from "./Error.ts";

/**
 * Branded names, qualified names and the reserved namespace URIs.
 *
 * @since 0.4.0
 * @category modules
 */
export * as Name from "./Name.ts";

/**
 * Source positions and spans.
 *
 * @since 0.4.0
 * @category modules
 */
export * as Position from "./Position.ts";

/**
 * The tagged parse errors and the `SaxError` union, flat.
 *
 * @deprecated Use the `XmlError` namespace (or the `./XmlError` subpath).
 * These flat re-exports go in the next minor release.
 * @since 0.1.0
 * @category errors
 */
export * from "./Error.ts";

/**
 * Branded names, qualified names and the reserved namespace URIs, flat.
 *
 * @deprecated Use the `Name` namespace (or the `./Name` subpath). These flat
 * re-exports go in the next minor release.
 * @since 0.1.0
 * @category names
 */
export * from "./Name.ts";

/**
 * Source positions and spans, flat. The `Position` type is now
 * `Position.Position`: the namespace takes its name.
 *
 * @deprecated Use the `Position` namespace (or the `./Position` subpath).
 * These flat re-exports go in the next minor release.
 * @since 0.1.0
 * @category positions
 */
export * from "./Position.ts";
