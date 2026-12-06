/**
 * Resource limits for untrusted input.
 *
 * Every parser in the library enforces a {@link Limits} record and fails with a
 * typed {@link LimitExceeded} as soon as the input exceeds one of them, so a
 * hostile document (deeply nested, with huge names or text, or simply endless)
 * costs bounded time and memory instead of exhausting the stack or the heap.
 *
 * Options take a `Partial<Limits>`: the fields you leave out keep the
 * current limits, {@link CurrentLimits}, which are {@link defaultLimits}
 * unless an application provides others. Pass `Infinity` to switch a limit
 * off, or {@link unlimited} to switch them all off for trusted input.
 */
import * as Context from "effect/Context";

/**
 * The resource limits every parser enforces; exceeding one fails with `LimitExceeded`.
 *
 * @since 0.1.0
 * @category models
 */
export interface Limits {
  /** Maximum element nesting depth. */
  readonly maxDepth: number;
  /** Maximum number of attributes on one element. */
  readonly maxAttributes: number;
  /** Maximum length of an element name, attribute name or PI target. */
  readonly maxNameLength: number;
  /**
   * Maximum length of any single run of character data: a text node, CDATA
   * section, comment, attribute value, PI body or DOCTYPE internal subset.
   * While streaming, this also bounds how much of one unfinished token is
   * buffered.
   */
  readonly maxTextLength: number;
  /**
   * Maximum size of the whole input: bytes for byte input, UTF-16 code units
   * for string input.
   */
  readonly maxTotalBytes: number;
  /**
   * Maximum total length of replacement text that entity references may add
   * to a document (with `dtd: "internal"`). Stops "billion laughs".
   */
  readonly maxEntityExpansion: number;
  /** Maximum nesting of entity references inside entity replacement text. */
  readonly maxEntityDepth: number;
}

/**
 * Conservative defaults, close to libxml2's: generous for real documents
 * (OOXML, ODF, EPUB, RDF/XML), small enough to stop hostile ones early.
 *
 * @since 0.1.0
 * @category limits
 */
export const defaultLimits: Limits = {
  maxDepth: 1024,
  maxAttributes: 1024,
  maxNameLength: 10_000,
  maxTextLength: 10_000_000,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxEntityExpansion: 1_000_000,
  maxEntityDepth: 64,
};

/**
 * No limits at all. Only for trusted input.
 *
 * @since 0.1.0
 * @category limits
 */
export const unlimited: Limits = {
  maxDepth: Infinity,
  maxAttributes: Infinity,
  maxNameLength: Infinity,
  maxTextLength: Infinity,
  maxTotalBytes: Infinity,
  maxEntityExpansion: Infinity,
  maxEntityDepth: Infinity,
};

/**
 * Fill in the limits a caller left out with the defaults.
 *
 * @since 0.1.0
 * @category limits
 */
export const resolveLimits = (limits?: Partial<Limits>): Limits =>
  limits === undefined || limits === defaultLimits
    ? defaultLimits
    : { ...defaultLimits, ...limits };

/**
 * The limits every parse runs under unless its options say otherwise:
 * {@link defaultLimits} until an application provides its own, once, for
 * every parser, validator and query that reads input. A call's own `limits`
 * option still wins, field by field.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Limits, Xml } from "@thomasfosterau/effect-xml"
 *
 * const deep = "<a>".repeat(20) + "</a>".repeat(20)
 * const program = Xml.parse(deep).pipe(
 *   Effect.provideService(Limits.CurrentLimits, { ...Limits.defaultLimits, maxDepth: 10 }),
 *   Effect.flip,
 * )
 * console.log(Effect.runSync(program)._tag) // "LimitExceeded"
 * ```
 *
 * @since 0.5.0
 * @category limits
 */
export const CurrentLimits: Context.Reference<Limits> = /*#__PURE__*/ Context.Reference<Limits>(
  "@thomasfosterau/effect-xml/Limits/CurrentLimits",
  { defaultValue: () => defaultLimits },
);
