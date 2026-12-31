/**
 * WHATWG HTML tree construction: the public drivers.
 *
 * The algorithm is in `../internal/html/`, one module per family of insertion
 * modes over a shared mutable state. The html5lib tree-construction suite is
 * the conformance gate (`tests/conformance.test.ts`). The result is the HTML
 * DOM of `./Node.ts`; `Html.toXml` converts it to the XML DOM.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { LimitExceeded, SaxError } from "../Error.ts";
import { type Limits, resolveLimits } from "../Limits.ts";
import { type ResolvedOptions, resolveSaxOptions, type SaxEvent } from "../Sax.ts";
import { convert as convertLexEvent } from "../internal/convert.ts";
import { Guard } from "../internal/guard.ts";
import { currentIsForeignContent } from "../internal/html/foreignContent.ts";
import type { TreeState } from "../internal/html/state.ts";
import * as Tree from "../internal/html/treeBuilder.ts";
import { isFault, Lexer } from "../internal/lexer.ts";
import { withCurrentLimits } from "../internal/limits.ts";
import { acceptAll, tryDrive } from "../internal/unwind.ts";
import { HTML_NS, MATHML_NS, SVG_NS } from "./Namespaces.ts";
import type { HtmlDocument, HtmlNode } from "./Node.ts";

/**
 * The context element of an HTML fragment parse: a local name and its
 * namespace (HTML unless written `svg <name>` or `math <name>`).
 *
 * @since 0.1.0
 * @category models
 */
export interface FragmentContext {
  readonly name: string;
  readonly ns: string;
}

/**
 * Read a context element as html5lib's `#document-fragment` lines and the
 * `context` option spell it: `td`, `svg path`, `math mi`. HTML names are
 * case-insensitive.
 *
 * @since 0.1.0
 * @category parsing
 */
export const parseFragmentContext = (spec: string): FragmentContext => {
  const [first = "", second] = spec.trim().split(/\s+/);
  if (second !== undefined && first.toLowerCase() === "svg") return { name: second, ns: SVG_NS };
  if (second !== undefined && first.toLowerCase() === "math") {
    return { name: second.toLowerCase(), ns: MATHML_NS };
  }
  return { name: first.toLowerCase(), ns: HTML_NS };
};

/**
 * Build a full HTML document (with implicit html/head/body) from a stream of
 * HTML-mode SAX events. Never fails on malformed markup; the error channel
 * carries only the input stream's own failures.
 *
 * @since 0.1.0
 * @category parsing
 */
export const buildDocument = <E, R>(
  events: Stream.Stream<SaxEvent, E, R>,
  options?: {
    readonly limits?: Partial<Limits>;
    readonly scripting?: boolean;
  },
): Effect.Effect<HtmlDocument, SaxError | E, R> =>
  withCurrentLimits(
    (limits) =>
      Effect.gen(function* () {
        const state = Tree.start(resolveLimits(limits), options?.scripting ?? false);
        yield* acceptAll(events, (ev) => Tree.accept(state, ev));

        return Tree.finish(state);
      }),
    options?.limits,
  );

/** Options for the coupled string drivers. */
interface StringBuildOptions {
  readonly entities?: Record<string, string>;
  readonly limits?: Partial<Limits>;
  readonly scripting?: boolean;
}

/**
 * The tokenizer and a tree builder in lockstep: after each event the builder
 * tells the tokenizer whether it is inside foreign content, so
 * raw-text/rcdata elements (title/style/script/textarea/plaintext) inside
 * SVG/MathML are parsed as ordinary elements.
 */
class Coupled {
  readonly state: TreeState;
  private readonly opts: ResolvedOptions;
  private readonly lexer: Lexer;
  private readonly guard: Guard;

  constructor(options: StringBuildOptions, context?: FragmentContext) {
    const opts = resolveSaxOptions({ ...options, mode: "html" });
    this.opts = opts;
    this.lexer = new Lexer({
      mode: "html",
      entities: opts.entities,
      content: false,
      scripting: opts.scripting,
    });
    this.guard = new Guard(opts.limits, false);
    this.state = Tree.start(opts.limits, opts.scripting, context);
    if (context !== undefined && context.ns === HTML_NS) this.lexer.startInContext(context.name);
    this.lexer.suppressRawText = currentIsForeignContent(this.state);
  }

  /** Read a chunk, as far as its tokens are complete (all of it, if it is the `last`): the limit it breaks, if any. */
  write(chunk: string, last: boolean): LimitExceeded | null {
    const { guard, lexer, opts, state } = this;
    const over = guard.input(chunk.length, lexer);
    if (over !== null) return over;
    lexer.push(chunk);
    if (last) lexer.close();
    const plainText = opts.whitespace === "preserve" && !opts.dropWhitespaceOnlyText;
    // One exception boundary around the whole loop, not a closure per token.
    const failed = tryDrive(() => {
      // One token at a time, so the builder can switch raw text off in between.
      for (let outs = lexer.pull(); outs !== null; outs = lexer.pull()) {
        for (const out of outs) {
          if (isFault(out)) continue; // HTML mode never faults
          const limit = guard.event(out);
          if (limit !== null) return limit;
          // The lexer's event is the builder's input unless a whitespace
          // policy rewrites (or drops) text.
          const ev = plainText ? out : convertLexEvent(out, opts);
          if (ev !== null) Tree.accept(state, ev);
          lexer.suppressRawText = currentIsForeignContent(state);
        }
      }
      return null;
    });
    return failed ?? (last ? null : guard.pending(lexer));
  }
}

/** Run a {@link Coupled} tokenizer and tree builder over a string. */
const runCoupled = <A>(
  input: string,
  options: StringBuildOptions | undefined,
  context: FragmentContext | undefined,
  result: (state: TreeState) => A,
): Effect.Effect<A, SaxError> =>
  withCurrentLimits((limits) => {
    const coupled = new Coupled({ ...options, limits }, context);
    const failed = coupled.write(input, true);
    return failed === null ? Effect.succeed(result(coupled.state)) : Effect.fail(failed);
  }, options?.limits);

/**
 * Build an HTML document from a stream of text, with the tokenizer and tree
 * builder coupled as in {@link buildDocumentString}: however the text is
 * split, the document is the one it builds from the whole.
 *
 * @since 0.8.0
 * @category parsing
 */
export const buildDocumentStream = <E, R>(
  input: Stream.Stream<string, E, R>,
  options?: StringBuildOptions,
): Effect.Effect<HtmlDocument, SaxError | E, R> =>
  withCurrentLimits(
    (limits) =>
      Effect.suspend(() => {
        const coupled = new Coupled({ ...options, limits });
        const write = (chunk: string, last: boolean) =>
          Effect.suspend(() => {
            const over = coupled.write(chunk, last);
            return over === null ? Effect.void : Effect.fail(over);
          });
        return Stream.runForEachArray(input, (chunks) => write(chunks.join(""), false)).pipe(
          Effect.andThen(write("", true)),
          Effect.map(() => Tree.finish(coupled.state)),
        );
      }),
    options?.limits,
  );

/**
 * Build an HTML document from a string with the tokenizer and tree builder
 * coupled: after each event the builder tells the tokenizer whether it is inside
 * foreign content, so raw-text/rcdata elements (title/style/script/textarea/
 * plaintext) inside SVG/MathML are parsed as ordinary elements.
 *
 * @since 0.1.0
 * @category parsing
 */
export const buildDocumentString = (
  input: string,
  options?: StringBuildOptions,
): Effect.Effect<HtmlDocument, SaxError> => runCoupled(input, options, undefined, Tree.finish);

/**
 * Parse an HTML fragment from a string with the WHATWG fragment parsing
 * algorithm, in the given context element: the nodes a browser's
 * `innerHTML` setter would put in that element.
 *
 * @since 0.1.0
 * @category parsing
 */
export const buildFragmentString = (
  input: string,
  context: FragmentContext,
  options?: StringBuildOptions,
): Effect.Effect<ReadonlyArray<HtmlNode>, SaxError> =>
  runCoupled(input, options, context, Tree.finishFragment);
