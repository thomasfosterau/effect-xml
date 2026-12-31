/**
 * The tokenizer behind every SAX consumer: a lexer, the resource limits, the
 * DOCTYPE's entities (with `dtd: "internal"`) and the conversion to SAX
 * events, fed input and drained as a consumer pulls. `Sax.tokenize` streams
 * its events; {@link runChunks} hands the events of complete input to a
 * callback, synchronously, for `Sax.forEach` and the tree builders.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Encoding from "../Encoding.ts";
import { LimitExceeded, MalformedDeclaration, type SaxError } from "../Error.ts";
import type { Position } from "../Position.ts";
import type { ResolvedOptions, SaxEvent } from "../Sax.ts";
import { convert } from "./convert.ts";
import { checkSubset, type DeclarationError, Dtd } from "./dtd.ts";
import { applyDefaults, Expander } from "./expansion.ts";
import { Guard } from "./guard.ts";
import {
  isDoctypeEvent,
  isEntityReferenceEvent,
  isFault,
  isStartElementEvent,
  Lexer,
  type LexOutput,
} from "./lexer.ts";
import { readDirectly } from "./direct.ts";
import { hasAsciiNames } from "./entities.ts";
import { quote } from "./quote.ts";
import { maybe } from "./optional.ts";

/**
 * One stream's tokenizing: the lexer, the limits, and (with `dtd:
 * "internal"`) the DOCTYPE's entities, turning written input into SAX events.
 * Lexes token by token, so a limit stops the lexer at the offending token
 * rather than after the whole chunk, converting each output as it comes.
 */
export class Tokenizer {
  /** The failure that ended the events, once there is one. */
  fault: SaxError | undefined = undefined;
  private ended = false;
  private readonly lexer: Lexer;
  private readonly guard: Guard;
  private readonly opts: ResolvedOptions;
  private readonly dtd: Dtd | undefined;
  private readonly expander: Expander | undefined;
  /** Whether the DTD declares attributes, whose defaults start tags take (see `applyDefaults`). */
  private defaults = false;
  /** The callback {@link run} hands events to. */
  private sink: (ev: SaxEvent) => boolean = () => true;

  /**
   * `reuse`: reuse events where the lexer can (see `LexerOptions.reuse`).
   * `eagerDtd` (tests only): with `dtd: "internal"`, read with the DTD-aware
   * grammars from the start (see `LexerOptions.eagerDtd`).
   */
  constructor(opts: ResolvedOptions, reuse = false, eagerDtd = false) {
    this.opts = opts;
    const dtd =
      opts.mode === "xml" && opts.dtd === "internal"
        ? new Dtd(opts.limits, opts.recover)
        : undefined;
    this.dtd = dtd;
    this.lexer = new Lexer({
      mode: opts.mode,
      entities: opts.entities,
      ...maybe("dtd", dtd),
      content: false,
      scripting: opts.scripting,
      positions: opts.positions,
      reuse,
      recover: opts.recover,
      eagerDtd,
    });
    this.expander = dtd === undefined ? undefined : new Expander(dtd, opts.entities, opts.recover);
    this.guard = new Guard(opts.limits, opts.mode === "xml");
  }

  /** Add input; a limit it breaks, if it does. */
  write(chunk: string): LimitExceeded | undefined {
    const over = this.guard.input(chunk.length, this.lexer);
    if (over !== null) return over;
    this.lexer.push(chunk);
    return undefined;
  }

  /** Where the last token read starts: the start of the events it was read as. */
  readonly position = (): Position => this.lexer.tokenPosition();

  /** Signal the end of the input. */
  close(): void {
    this.ended = true;
    this.lexer.close();
  }

  /**
   * Hand the events of the input written so far to `transform`, stopping when it
   * returns `false`, or after a whole token once `full` returns `true`.
   * Returns whether the lexer ran dry (or failed, setting {@link fault}).
   */
  run(transform: (ev: SaxEvent) => boolean, full?: () => boolean): boolean {
    if (this.fault !== undefined) return true;
    this.sink = transform;
    const dry = this.lexer.pullEach(this.each, full);
    if (dry && !this.ended && this.fault === undefined) {
      this.fault = this.guard.pending(this.lexer) ?? undefined;
    }
    return dry || this.fault !== undefined;
  }

  /** Keep one output; `false` once it is (or has become) a fault, or the sink is full. */
  private readonly accept = (lexOutput: LexOutput): boolean => {
    if (isFault(lexOutput)) {
      this.fault = lexOutput.error;
      return false;
    }
    const over = this.guard.event(lexOutput);
    if (over !== null) {
      // Without positions in events, the limit points at the token's start.
      this.fault = this.opts.positions
        ? over
        : new LimitExceeded({
            limit: over.limit,
            max: over.max,
            position: Option.some(this.lexer.tokenPosition()),
          });
      return false;
    }
    const ev = convert(lexOutput, this.opts);
    return ev === null || this.sink(ev);
  };

  /** Read an internal subset: its declarations, or with `dtd: "ignore"` only whether they are well-formed. */
  private subset(subset: string): DeclarationError | null {
    if (this.dtd === undefined) return this.opts.recover ? null : checkSubset(subset);
    const error = this.dtd.declare(subset);
    this.defaults = this.dtd.declaresAttributes;
    return error;
  }

  /** Keep a DOCTYPE, unless its internal subset is not well-formed. */
  private doctype(doctype: Extract<LexOutput, { _tag: "Doctype" }>): LexOutput {
    const subset = doctype.internalSubset;
    const error = subset === null ? null : this.subset(subset);
    if (subset === null || error === null) return doctype;
    const found = subset.slice(error.offset, error.offset + 1);
    const fault = new MalformedDeclaration({
      construct: "DOCTYPE internal subset",
      expected: error.expected,
      found: found === "" ? "end of input" : quote(found),
      position: doctype.span.start,
    });
    return { _tag: "Fault", error: fault };
  }

  // Only an entity reference can stand for several outputs; the rest are kept
  // one for one, without an array per output.
  private readonly each = (raw: LexOutput): boolean => {
    if (isDoctypeEvent(raw)) return this.accept(this.doctype(raw));
    const { dtd, expander } = this;
    if (dtd === undefined || expander === undefined) return this.accept(raw);
    return isEntityReferenceEvent(raw)
      ? expander.expand(raw).every((lexOutput) => this.declared(dtd, lexOutput))
      : this.declared(dtd, raw);
  };

  /** Keep one output, a start tag with the attributes the DTD declares for it. */
  private declared(dtd: Dtd, lexOutput: LexOutput): boolean {
    return this.accept(
      this.defaults && isStartElementEvent(lexOutput)
        ? applyDefaults(dtd, lexOutput, this.position)
        : lexOutput,
    );
  }
}

/**
 * Tokenize complete input synchronously, handing each event to `transform` (as
 * `Sax.tokenize` would emit them for these chunks) until it returns a
 * failure. Returns the first failure, the tokenizer's or `transform`'s. With
 * `reuse`, `transform` must be done with each event before it returns (see
 * `LexerOptions.reuse`).
 */
export const runChunks = (
  { chunks, failure: last }: Chunks,
  opts: ResolvedOptions,
  transform: (ev: SaxEvent, position: () => Position) => SaxError | null,
  reuse = false,
): SaxError | null => {
  // XML, all of it here: read it directly, and with the lexer only from
  // where that stops (the events up to there are the same: recovering, the
  // direct read stops at anything strict XML would not read). With `dtd:
  // "internal"`, as the lexer reads it until a DOCTYPE declares something
  // (see `Lexer.afterDoctype`): the direct read stops at an internal subset.
  let skip = 0;
  if (
    last === undefined &&
    opts.mode === "xml" &&
    (opts.dtd === "ignore" || hasAsciiNames(opts.entities))
  ) {
    const direct = readDirectly(chunks.join(""), opts, transform, reuse);
    if (direct === null || !Predicate.hasProperty(direct, "stoppedAfter")) return direct;
    skip = direct.stoppedAfter;
  }
  const tokenizer = new Tokenizer(opts, reuse);
  let failure: SaxError | null = null;
  const sink = (ev: SaxEvent): boolean => {
    if (skip > 0) {
      skip--;
      return true;
    }
    return (failure = transform(ev, tokenizer.position)) === null;
  };
  const early = Array.findFirst(chunks, (chunk): Option.Option<SaxError> => {
    if (chunk === "") return Option.none();
    const over = tokenizer.write(chunk);
    if (over !== undefined) return Option.some(over);
    tokenizer.run(sink);
    return Option.fromNullishOr(failure ?? tokenizer.fault);
  });
  if (Option.isSome(early)) return early.value;
  if (last !== undefined) return last;
  tokenizer.close();
  tokenizer.run(sink);
  return failure ?? tokenizer.fault ?? null;
};

/**
 * Complete input as chunks of text, and the failure that follows
 * them (a decoding failure at the end of the bytes), if any.
 */
export interface Chunks {
  readonly chunks: ReadonlyArray<string>;
  readonly failure?: SaxError;
}

/**
 * The text of a complete byte array, in the chunks `Sax.tokenizeByteArray`
 * tokenizes.
 */
export const decodeChunks = (input: Uint8Array, options: Encoding.DecodeOptions): Chunks => {
  const decoder = new Encoding.ByteDecoder(options);
  const first = decoder.write(input);
  if (!Predicate.isString(first)) return { chunks: [], failure: first };
  const rest = decoder.end();
  return Predicate.isString(rest) ? { chunks: [first, rest] } : { chunks: [first], failure: rest };
};
