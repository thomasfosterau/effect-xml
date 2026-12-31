/**
 * Byte input: encoding detection and decoding.
 *
 * XML documents carry their encoding in the bytes themselves. {@link sniffXml}
 * implements XML 1.0 Appendix F: a byte order mark wins, then an external hint
 * (a MIME `charset`, per RFC 7303), then the `encoding` of the XML declaration,
 * read in whichever family (UTF-8/ASCII-compatible, UTF-16, UTF-32) the first
 * four bytes point to, and finally UTF-8. Decoding is strict: a byte sequence
 * that is invalid in the detected encoding is a typed
 * {@link InvalidByteSequence}, never a silent U+FFFD.
 *
 * HTML follows the WHATWG encoding-sniffing algorithm instead
 * ({@link sniffHtml}): byte order mark, transport hint, a `<meta charset>`
 * prescan of the first 1024 bytes, then windows-1252. As browsers do, HTML is
 * decoded leniently, with U+FFFD for invalid bytes.
 *
 * {@link decode} is the streaming stage both use: it buffers just enough of the
 * input to detect the encoding, then decodes chunk by chunk, carrying
 * multi-byte sequences that straddle a chunk boundary over to the next chunk.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import {
  InvalidByteSequence,
  LimitExceeded,
  UnsupportedEncoding,
  type DecodeError,
} from "./Error.ts";
import { withCurrentLimits, withCurrentLimitsStream } from "./internal/limits.ts";
import { defaultLimits, type Limits } from "./Limits.ts";

/** `f(0) … f(n - 1)`; unlike `Array.makeBy`, which clamps `n` to at least 1, empty for `n = 0`. */
const times = <A>(count: number, transform: (i: number) => A): Array<A> =>
  globalThis.Array.from({ length: count }, (_, index) => transform(index));

// -----------------------------------------------------------------------------
// Detection
// -----------------------------------------------------------------------------

/** A TextDecoder for any label; `None` for a label it doesn't know (the constructor throws a RangeError). */
const makeTextDecoder: (
  label: string,
  options?: ConstructorParameters<typeof TextDecoder>[1],
) => Option.Option<TextDecoder> = Option.liftThrowable(
  (label: string, options?: ConstructorParameters<typeof TextDecoder>[1]) =>
    new TextDecoder(label, options),
);

/**
 * How the encoding was determined.
 *
 * @since 0.1.0
 * @category models
 */
export type EncodingSource = "bom" | "hint" | "declaration" | "meta" | "default";

/**
 * The result of sniffing: the encoding, and how many leading bytes are a byte order mark.
 *
 * @since 0.1.0
 * @category models
 */
export interface Detected {
  /** A canonical encoding name (a WHATWG name, or `utf-32le`/`utf-32be`). */
  readonly encoding: string;
  readonly bomLength: number;
  readonly source: EncodingSource;
}

/**
 * What sniffing found: the encoding, `Option.none()` while it needs more bytes
 * than it has, or an encoding it can't decode.
 *
 * @since 0.6.0
 * @category models
 */
export type Sniffed = Result.Result<Option.Option<Detected>, UnsupportedEncoding>;

const needMore: Sniffed = Result.succeed(Option.none());
const found = (detected: Detected): Sniffed => Result.succeed(Option.some(detected));

/**
 * Options for {@link sniffXml} and {@link sniffHtml}.
 *
 * @since 0.1.0
 * @category options
 */
export interface SniffOptions {
  /**
   * An external encoding hint, such as the `charset` of a `Content-Type`. It
   * overrides the document's own declaration, but not a byte order mark.
   */
  readonly encoding?: string;
}

const bomOf = (bytes: Uint8Array): Option.Option<Detected & { readonly encoding: Family }> => {
  const mark = (encoding: Family, bomLength: number) =>
    Option.some<Detected & { readonly encoding: Family }>({ encoding, bomLength, source: "bom" });
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff)
    return mark("utf-32be", 4);
  if (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00)
    return mark("utf-32le", 4);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return mark("utf-8", 3);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return mark("utf-16be", 2);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return mark("utf-16le", 2);
  return Option.none();
};

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>): boolean =>
  prefix.every((xValue, index) => bytes[index] === xValue);

type Family = "utf-8" | "utf-16le" | "utf-16be" | "utf-32le" | "utf-32be";

/** The encoding family the first bytes of an XML document (`<?xml` or `<`) point to. */
const familyOf = (bytes: Uint8Array): Family | "ebcdic" => {
  if (startsWith(bytes, [0x00, 0x00, 0x00, 0x3c])) return "utf-32be";
  if (startsWith(bytes, [0x3c, 0x00, 0x00, 0x00])) return "utf-32le";
  if (startsWith(bytes, [0x00, 0x3c, 0x00, 0x3f])) return "utf-16be";
  if (startsWith(bytes, [0x3c, 0x00, 0x3f, 0x00])) return "utf-16le";
  if (startsWith(bytes, [0x4c, 0x6f, 0xa7, 0x94])) return "ebcdic";
  return "utf-8";
};

const unitSize = (family: Family): number =>
  family.startsWith("utf-32") ? 4 : family.startsWith("utf-16") ? 2 : 1;

/**
 * Read code units of a family as characters (at most `max` of them), enough
 * to parse the (ASCII-only) XML declaration. Non-ASCII units become U+FFFD;
 * they cannot occur in a well-formed declaration.
 */
const readAscii = (bytes: Uint8Array, family: Family, from: number, max = Infinity): string => {
  const size = unitSize(family);
  const little = family.endsWith("le");
  const count = Math.min(max, Math.max(0, Math.floor((bytes.length - from) / size)));
  const byte = (index: number): number => bytes[index] ?? 0;
  // The code unit at `i`, from `size` bytes in the family's byte order.
  const unitAt = (index: number): number =>
    size === 1
      ? byte(index)
      : size === 2
        ? little
          ? byte(index) + byte(index + 1) * 0x100
          : byte(index) * 0x100 + byte(index + 1)
        : little
          ? byte(index) +
            byte(index + 1) * 0x100 +
            byte(index + 2) * 0x10000 +
            byte(index + 3) * 0x1000000
          : byte(index) * 0x1000000 +
            byte(index + 1) * 0x10000 +
            byte(index + 2) * 0x100 +
            byte(index + 3);
  return times(count, (index) => {
    const unit = unitAt(from + index * size);
    return unit < 0x80 ? globalThis.String.fromCharCode(unit) : "\uFFFD";
  }).join("");
};

/** How far into the input the XML declaration may run before we stop looking. */
const DECLARATION_WINDOW = 4096;

const declarationEncoding =
  /^<\?xml[ \t\r\n][^?>]*?\bencoding[ \t\r\n]*=[ \t\r\n]*(["'])([A-Za-z][A-Za-z0-9._-]*)\1/;

/**
 * Canonical name of an encoding label, or `Option.none()` when it is not one we can decode.
 *
 * @since 0.1.0
 * @category sniffing
 */
export const canonicalEncoding = (label: string): Option.Option<string> => {
  const lowerCase = label.trim().toLowerCase();
  if (lowerCase === "utf-32" || lowerCase === "ucs-4" || lowerCase === "iso-10646-ucs-4")
    return Option.some("utf-32");
  if (
    lowerCase === "utf-16" ||
    lowerCase === "iso-10646-ucs-2" ||
    lowerCase === "ucs-2" ||
    lowerCase === "csunicode"
  )
    return Option.some("utf-16");
  if (lowerCase === "utf-32le" || lowerCase === "utf-32be") return Option.some(lowerCase);
  if (HashSet.has(LATIN1_LABELS, lowerCase)) return Option.some("iso-8859-1");
  if (HashSet.has(ASCII_LABELS, lowerCase)) return Option.some("us-ascii");
  return Option.map(makeTextDecoder(lowerCase), (data) => data.encoding);
};

// WHATWG folds these into windows-1252, which differs from them in 0x80-0x9F.
// XML means what they say, so they are decoded exactly.
const LATIN1_LABELS = HashSet.make(
  "iso-8859-1",
  "iso_8859-1",
  "iso8859-1",
  "latin1",
  "l1",
  "iso-ir-100",
  "cp819",
  "ibm819",
  "csisolatin1",
  "iso_8859-1:1987",
);
const ASCII_LABELS = HashSet.make(
  "us-ascii",
  "ascii",
  "ansi_x3.4-1968",
  "iso-ir-6",
  "iso646-us",
  "us",
  "ibm367",
  "cp367",
  "csascii",
);

const isUtf16 = (entry: string): boolean =>
  entry === "utf-16" || entry === "utf-16le" || entry === "utf-16be";
const isUtf32 = (entry: string): boolean =>
  entry === "utf-32" || entry === "utf-32le" || entry === "utf-32be";

/** Whether a declared encoding agrees with the family the bytes are in (and the byte order mark, if any). */
const agrees = (declared: string, family: Family, bom: boolean): boolean => {
  // A UTF-8 byte order mark means UTF-8, not just "ASCII-compatible".
  if (bom && family === "utf-8") return declared === "utf-8";
  if (family.startsWith("utf-16")) return declared === "utf-16" || declared === family;
  if (family.startsWith("utf-32")) return declared === "utf-32" || declared === family;
  return !isUtf16(declared) && !isUtf32(declared);
};

const unsupported = (encoding: string, reason: string): Sniffed =>
  Result.fail(new UnsupportedEncoding({ encoding, reason }));

const resolveHint = (hint: string, family: Family): Sniffed => {
  const canonical = canonicalEncoding(hint);
  if (Option.isNone(canonical)) return unsupported(hint, "unknown encoding label");
  const encoding = canonical.value;
  if (encoding === "utf-16" || encoding === "utf-32") {
    // The byte order comes from the first bytes, as for a declaration.
    if (!family.startsWith(encoding))
      return unsupported(hint, `the document's first bytes indicate ${family}`);
    return found({ encoding: family, bomLength: 0, source: "hint" });
  }
  return found({ encoding, bomLength: 0, source: "hint" });
};

/** How much of the input to read first for the XML declaration: enough for nearly every one. */
const SHORT_WINDOW = 128;

/**
 * Whether `text`, read with at most `max` characters, holds all that
 * {@link sniffXml} reads of the input: its first six characters, or the text
 * up to the first `?>`. It then reads the same as the whole input would.
 */
const holdsDeclaration = (text: string, max: number): boolean =>
  text.length < max || text.indexOf("?>") !== -1 || !/^<\?xml[ \t\r\n]/.test(text);

/**
 * The start of the input from `from` on, as {@link readAscii} reads it, far
 * enough to hold an XML declaration: up to its `?>` (or the end of the
 * input), or just its first characters when it doesn't open with one. The
 * first SHORT_WINDOW characters nearly always hold it all, then the first
 * DECLARATION_WINDOW, so the rest of the first chunk is read only when they
 * don't: reading it costs far more than decoding it, and for a small document
 * it was most of the cost of sniffing.
 */
const declarationText = (head: Uint8Array, family: Family, from: number): string => {
  const read = (max: number) => readAscii(head, family, from, max);
  const short = read(SHORT_WINDOW);
  if (holdsDeclaration(short, SHORT_WINDOW)) return short;
  const window = read(DECLARATION_WINDOW);
  return holdsDeclaration(window, DECLARATION_WINDOW) ? window : read(Infinity);
};

/**
 * Detect the encoding of an XML document from its first bytes (XML 1.0
 * Appendix F): `Option.none()` until enough bytes are available (pass
 * `final` once `head` is the whole input), or an {@link UnsupportedEncoding}.
 *
 * @example
 * ```ts
 * import * as Option from "effect/Option"
 * import * as Result from "effect/Result"
 * import { Encoding } from "@thomasfosterau/effect-xml"
 *
 * const bytes = new TextEncoder().encode(`<?xml version="1.0" encoding="ISO-8859-1"?><a/>`)
 * const sniffed = Encoding.sniffXml(bytes, true)
 * if (Result.isSuccess(sniffed) && Option.isSome(sniffed.success)) {
 *   console.log(sniffed.success.value.encoding) // "iso-8859-1"
 * }
 * ```
 *
 * @since 0.1.0
 * @category sniffing
 */
export const sniffXml = (head: Uint8Array, final: boolean, options?: SniffOptions): Sniffed => {
  if (head.length < 4 && !final) return needMore;
  const bom = bomOf(head);
  const family: Family | "ebcdic" = Option.match(bom, {
    onNone: () => familyOf(head),
    onSome: (other) => other.encoding,
  });
  if (family === "ebcdic") return unsupported("EBCDIC", "EBCDIC encodings are not supported");
  if (Option.isNone(bom) && options?.encoding !== undefined)
    return resolveHint(options.encoding, family);
  const bomOrDefault = (): Sniffed =>
    found(
      Option.getOrElse(bom, (): Detected => ({
        encoding: family,
        bomLength: 0,
        source: "default",
      })),
    );

  // Read the declaration in the detected family, once it is complete.
  const text = declarationText(
    head,
    family,
    Option.match(bom, { onNone: () => 0, onSome: (other) => other.bomLength }),
  );
  if (!final && text.length < 6 && text === "<?xml".slice(0, text.length)) return needMore;
  if (!/^<\?xml[ \t\r\n]/.test(text)) return bomOrDefault();
  const end = text.indexOf("?>");
  if (end === -1 && !final && head.length < DECLARATION_WINDOW) return needMore;
  const match = declarationEncoding.exec(end === -1 ? text : text.slice(0, end));
  // No encoding declared: UTF-8, or UTF-16/32 recognised from the bytes.
  if (match === null) return bomOrDefault();
  // The pattern's second group is the label; it is always present on a match.
  const [, , label = ""] = match;
  const canonical = canonicalEncoding(label);
  if (Option.isNone(canonical)) return unsupported(label, "unknown encoding label");
  const declared = canonical.value;
  if (!agrees(declared, family, Option.isSome(bom))) {
    const what = Option.isSome(bom) ? "the byte order mark" : "the document's first bytes";
    return unsupported(
      label,
      `the declared encoding contradicts ${what}, which indicate ${family}`,
    );
  }
  if (Option.isSome(bom)) return found(bom.value);
  if (family !== "utf-8") return found({ encoding: family, bomLength: 0, source: "declaration" });
  return found({ encoding: declared, bomLength: 0, source: "declaration" });
};

/** How much of an HTML document the `<meta>` prescan looks at. */
const PRESCAN_WINDOW = 1024;

/**
 * Detect the encoding of an HTML document (the WHATWG encoding-sniffing
 * algorithm): byte order mark, transport hint, `<meta charset>` prescan of the
 * first 1024 bytes, then windows-1252.
 *
 * @since 0.1.0
 * @category sniffing
 */
export const sniffHtml = (head: Uint8Array, final: boolean, options?: SniffOptions): Sniffed => {
  if (head.length < 3 && !final) return needMore;
  // WHATWG knows only the UTF-8 and UTF-16 byte order marks.
  if (startsWith(head, [0xef, 0xbb, 0xbf]))
    return found({ encoding: "utf-8", bomLength: 3, source: "bom" });
  if (startsWith(head, [0xfe, 0xff]))
    return found({ encoding: "utf-16be", bomLength: 2, source: "bom" });
  if (startsWith(head, [0xff, 0xfe]))
    return found({ encoding: "utf-16le", bomLength: 2, source: "bom" });
  const label = options?.encoding;
  if (label !== undefined)
    return Option.match(htmlEncoding(label), {
      onNone: () => unsupported(label, "unknown encoding label"),
      onSome: (encoding) => found({ encoding, bomLength: 0, source: "hint" }),
    });
  if (head.length < PRESCAN_WINDOW && !final) return needMore;
  return found(
    Option.match(prescan(head.subarray(0, PRESCAN_WINDOW)), {
      onNone: (): Detected => ({ encoding: "windows-1252", bomLength: 0, source: "default" }),
      onSome: (encoding): Detected => ({ encoding, bomLength: 0, source: "meta" }),
    }),
  );
};

/** An encoding label as HTML resolves it (WHATWG "get an encoding"). */
const htmlEncoding = (label: string): Option.Option<string> =>
  Option.map(makeTextDecoder(label.trim()), (data) => data.encoding);

/**
 * The WHATWG `<meta>` prescan, simplified to a scan over the bytes as Latin-1:
 * comments are skipped (an unclosed one to the end), and the first `<meta>`
 * with a usable `charset`, or an `http-equiv="content-type"` with a `content`
 * naming one, decides.
 */
const prescan = (bytes: Uint8Array): Option.Option<string> => {
  // At most PRESCAN_WINDOW bytes, so one `fromCharCode` call takes them all.
  const text = globalThis.String.fromCharCode(...bytes);
  const tag = /<!--(?:-?>|[\s\S]*?(?:-->|$))|<meta(?=[\s/])([^>]*)>?/gi;
  return Array.findFirst(Array.fromIterable(text.matchAll(tag)), (match) =>
    match[1] === undefined ? Option.none() : metaEncoding(match[1]),
  );
};

/** The encoding one `<meta>` tag's attributes declare, if it declares a usable one. */
const metaEncoding = (attributes: string): Option.Option<string> => {
  const attr = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"?|'([^']*)'?|([^\s>]*)))?/g;
  // The first occurrence of an attribute wins.
  const attrs = Array.reduce(
    Array.fromIterable(attributes.matchAll(attr)),
    HashMap.empty<string, string>(),
    (acc, match) => {
      const name = (match[1] ?? "").toLowerCase();
      return HashMap.has(acc, name)
        ? acc
        : HashMap.set(acc, name, match[2] ?? match[3] ?? match[4] ?? "");
    },
  );
  const charset = HashMap.get(attrs, "charset");
  const content = HashMap.get(attrs, "content");
  const label = Option.isSome(charset)
    ? charset.value
    : Option.getOrUndefined(HashMap.get(attrs, "http-equiv"))?.toLowerCase() === "content-type"
      ? Option.getOrUndefined(Option.flatMap(content, charsetFromContent))
      : undefined;
  if (label === undefined) return Option.none();
  return Option.map(htmlEncoding(label), (encoding) =>
    // A document that got this far in ASCII can't be UTF-16 (WHATWG prescan).
    encoding === "utf-16le" || encoding === "utf-16be"
      ? "utf-8"
      : encoding === "x-user-defined"
        ? "windows-1252"
        : encoding,
  );
};

/** WHATWG "extracting a character encoding from a meta element". */
const charsetFromContent = (content: string): Option.Option<string> => {
  const match = /charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;"']+))/i.exec(content);
  return match === null ? Option.none() : Option.fromUndefinedOr(match[1] ?? match[2] ?? match[3]);
};

// -----------------------------------------------------------------------------
// Decoders
// -----------------------------------------------------------------------------

/** A stateful decoder: `decode` returns the text of the bytes so far, or the byte offset of invalid input. */
interface Decoder {
  decode(bytes: Uint8Array, final: boolean): string | number;
}

/** TextDecoder, with the failing chunk's starting offset as the error offset. */
const textDecoder = (decoder: TextDecoder): Decoder => {
  let offset = 0;
  // A fatal TextDecoder throws a TypeError on invalid input.
  const decodeChunk = Option.liftThrowable((bytes: Uint8Array, final: boolean) =>
    decoder.decode(bytes, { stream: !final }),
  );
  return {
    decode(bytes, final) {
      return Option.match(decodeChunk(bytes, final), {
        onNone: () => offset,
        onSome: (out) => {
          offset += bytes.length;
          return out;
        },
      });
    },
  };
};

/** ISO-8859-1 (exactly, not windows-1252) or strict US-ASCII. */
const singleByte = (max: number): Decoder => {
  let offset = 0;
  return {
    decode(bytes) {
      const bad = bytes.findIndex((byte) => byte > max);
      if (bad !== -1) return offset + bad;
      // `fromCharCode` in slices of 8192, under the engines' argument-count limit.
      const out = times(Math.ceil(bytes.length / 8192), (index) =>
        globalThis.String.fromCharCode(...bytes.subarray(index * 8192, (index + 1) * 8192)),
      ).join("");
      offset += bytes.length;
      return out;
    },
  };
};

/** UTF-32, which TextDecoder doesn't support. */
const utf32 = (little: boolean): Decoder => {
  let offset = 0;
  let carry = new Uint8Array(0);
  return {
    decode(bytes, final) {
      const all = carry.byteLength === 0 ? bytes : concat(carry, bytes);
      const whole = all.byteLength - (all.byteLength % 4);
      if (final && whole !== all.byteLength) return offset + whole;
      const view = new DataView(all.buffer, all.byteOffset, whole);
      const codePoints = times(whole / 4, (index) => view.getUint32(index * 4, little));
      const bad = codePoints.findIndex((cp) => cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff));
      if (bad !== -1) return offset + bad * 4;
      // `fromCodePoint` in slices of 8192, under the engines' argument-count limit.
      const out = times(Math.ceil(codePoints.length / 8192), (index) =>
        globalThis.String.fromCodePoint(...codePoints.slice(index * 8192, (index + 1) * 8192)),
      ).join("");
      offset += whole;
      carry = all.slice(whole);
      return out;
    },
  };
};

/** The encodings decoded here rather than by TextDecoder. */
interface OwnDecoders {
  readonly [encoding: string]: () => Decoder;
}
const OWN_DECODERS: OwnDecoders = {
  "iso-8859-1": () => singleByte(0xff),
  "us-ascii": () => singleByte(0x7f),
  "utf-32le": () => utf32(true),
  "utf-32be": () => utf32(false),
};

/**
 * The decoder for a canonical encoding name. Sniffing only reports names that
 * `canonicalEncoding` / TextDecoder accept, so the TextDecoder always exists.
 */
const decoderFor = (encoding: string, fatal: boolean): Decoder => {
  const own = OWN_DECODERS[encoding];
  if (own !== undefined) return own();
  return Option.match(makeTextDecoder(encoding, { fatal, ignoreBOM: true }), {
    onNone: (): Decoder => ({ decode: () => 0 }),
    onSome: textDecoder,
  });
};

const concat = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const out = new Uint8Array(left.length + right.length);
  out.set(left, 0);
  out.set(right, left.length);
  return out;
};

// -----------------------------------------------------------------------------
// Streaming
// -----------------------------------------------------------------------------

/**
 * Options for {@link decode} and {@link decodeBytes}.
 *
 * @since 0.1.0
 * @category options
 */
export interface DecodeOptions extends SniffOptions {
  /** `"xml"` (default) sniffs per XML 1.0 Appendix F and decodes strictly; `"html"` per WHATWG, leniently. */
  readonly mode?: "xml" | "html";
  /**
   * Fail with {@link LimitExceeded} once the input is longer than this many
   * bytes. Defaults to the current {@link Limits.CurrentLimits}' `maxTotalBytes`
   * (1 GiB with the default limits); pass `Infinity` for no limit.
   */
  readonly maxTotalBytes?: number;
}

/** The options with the size limit in effect: the call's own, or the current one. */
const withLimit = (limits: Partial<Limits>, options?: DecodeOptions): DecodeOptions => ({
  maxTotalBytes: limits.maxTotalBytes ?? defaultLimits.maxTotalBytes,
  ...options,
});

/** @internal The decoding state machine behind {@link decode}. */
export class ByteDecoder {
  private head: Uint8Array = new Uint8Array(0);
  private decoder: Option.Option<Decoder> = Option.none();
  private encoding = "";
  private total = 0;
  /** Bytes dropped as a byte order mark, so error offsets count from the start of the input. */
  private skipped = 0;

  private readonly options: DecodeOptions;

  constructor(options: DecodeOptions = {}) {
    this.options = options;
  }

  /** The detected encoding, once known. */
  get detected(): Option.Option<string> {
    return Option.map(this.decoder, () => this.encoding);
  }

  write(bytes: Uint8Array): string | DecodeError | LimitExceeded {
    this.total += bytes.length;
    const max = this.options.maxTotalBytes ?? Infinity;
    if (this.total > max)
      return new LimitExceeded({ limit: "maxTotalBytes", max, position: Option.none() });
    return Option.match(this.decoder, {
      onNone: () => this.sniff(concat(this.head, bytes), false),
      onSome: (decoder) => this.runWith(decoder, bytes, false),
    });
  }

  end(): string | DecodeError {
    return Option.match(this.decoder, {
      onNone: () => this.sniff(this.head, true),
      onSome: (decoder) => this.runWith(decoder, new Uint8Array(0), true),
    });
  }

  private sniff(head: Uint8Array, final: boolean): string | DecodeError {
    const sniffer = this.options.mode === "html" ? sniffHtml : sniffXml;
    return Result.match(sniffer(head, final, this.options), {
      onFailure: (error): string | DecodeError => error,
      onSuccess: Option.match({
        onNone: () => {
          this.head = head;
          return "";
        },
        onSome: (detected) => this.start(detected, head, final),
      }),
    });
  }

  /** Start decoding `head` (and what follows) in the encoding sniffing found. */
  private start(detected: Detected, head: Uint8Array, final: boolean): string | DecodeError {
    this.head = new Uint8Array(0);
    this.encoding = detected.encoding;
    this.skipped = detected.bomLength;
    const decoder = decoderFor(detected.encoding, this.options.mode !== "html");
    this.decoder = Option.some(decoder);
    return this.runWith(decoder, head.subarray(detected.bomLength), final);
  }

  private runWith(decoder: Decoder, bytes: Uint8Array, final: boolean): string | DecodeError {
    const out = decoder.decode(bytes, final);
    return Predicate.isNumber(out)
      ? new InvalidByteSequence({ encoding: this.encoding, offset: out + this.skipped })
      : out;
  }
}

/** A decoder's output as an effect: the text, or its failure. */
const lift = (out: string | DecodeError | LimitExceeded) =>
  Predicate.isString(out) ? Effect.succeed(out) : Effect.fail(out);

/**
 * Decode a stream of bytes into a stream of text, detecting the encoding from
 * the input (see {@link sniffXml} and {@link sniffHtml}). Chunks may split
 * multi-byte sequences anywhere.
 *
 * @since 0.1.0
 * @category decoding
 */
export const decode =
  (options?: DecodeOptions) =>
  <E, R>(
    input: Stream.Stream<Uint8Array, E, R>,
  ): Stream.Stream<string, E | DecodeError | LimitExceeded, R> =>
    withCurrentLimitsStream((limits) =>
      Stream.suspend(() => {
        const decoder = new ByteDecoder(withLimit(limits, options));
        const body = input.pipe(Stream.mapEffect((chunk) => lift(decoder.write(chunk))));
        const tail = Stream.fromEffect(Effect.suspend(() => lift(decoder.end())));
        return Stream.concat(body, tail).pipe(Stream.filter(String.isNonEmpty));
      }),
    );

/**
 * Decode a complete byte array into text, detecting the encoding.
 *
 * @since 0.1.0
 * @category decoding
 */
export const decodeBytes = (
  bytes: Uint8Array,
  options?: DecodeOptions,
): Effect.Effect<string, DecodeError | LimitExceeded> =>
  withCurrentLimits((limits) =>
    Effect.suspend(() => {
      const decoder = new ByteDecoder(withLimit(limits, options));
      const first = decoder.write(bytes);
      if (!Predicate.isString(first)) return Effect.fail(first);
      const rest = decoder.end();
      return Predicate.isString(rest) ? Effect.succeed(first + rest) : Effect.fail(rest);
    }),
  );
