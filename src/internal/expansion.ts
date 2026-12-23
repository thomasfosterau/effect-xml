/**
 * Expansion of entities whose replacement text contains markup, and of
 * attribute-list defaults (with `dtd: "internal"`).
 *
 * A reference to such an entity reaches the SAX layer as an `EntityReference`
 * event. Its replacement text is lexed with the document's own tables and
 * spliced in, with every event given the reference's span. Each entity is
 * lexed once and its events reused, so a document with many references costs
 * linear time, while each use still counts against the expansion budget.
 */
import { unsafeAttrName } from "../Name.ts";
import { InvalidEntity, LimitExceeded, type LexError } from "../Error.ts";
import type { Position, Span } from "../Position.ts";
import { collapse, type Dtd } from "./dtd.ts";
import type { ExpansionFailure } from "./entities.ts";
import * as Arr from "effect/Array";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import {
  isDoctypeEvent,
  isEndElementEvent,
  isEntityReferenceEvent,
  isFault,
  isStartElementEvent,
  isXmlDeclarationEvent,
  Lexer,
  type LexEvent,
  type LexOutput,
} from "./lexer.ts";

type Failure = LexError | LimitExceeded;

interface Expansion {
  readonly events: ReadonlyArray<LexEvent>;
  /** The replacement text one use adds, nested entities included. */
  readonly charge: number;
}

const withSpan = (ev: LexEvent, span: Span): LexEvent =>
  isStartElementEvent(ev)
    ? { ...ev, span, attributes: ev.attributes.map((a) => ({ ...a, span })) }
    : { ...ev, span };

export class Expander {
  private readonly cache = MutableHashMap.empty<string, Expansion>();

  private readonly dtd: Dtd;
  private readonly entities: Record<string, string>;
  /**
   * Whether to repair replacement text that isn't well-formed: it is lexed
   * recovering, declarations in it are dropped, and it is balanced (an end
   * tag with no start in it is dropped, and the elements left open are
   * closed at its end), so a reference still stands for whole elements.
   */
  private readonly recover: boolean;

  constructor(dtd: Dtd, entities: Record<string, string>, recover = false) {
    this.dtd = dtd;
    this.entities = entities;
    this.recover = recover;
  }

  /** The events a markup entity reference stands for, or the fault it causes. */
  expand(ref: Extract<LexEvent, { _tag: "EntityReference" }>): ReadonlyArray<LexOutput> {
    const out = this.get(ref.name, [], ref.span);
    if (!("events" in out)) return [{ _tag: "Fault", error: out }];
    return out.events.map((ev) => withSpan(ev, ref.span));
  }

  private fail(name: string, span: Span, failure: ExpansionFailure): Failure {
    return failure.limit !== undefined
      ? new LimitExceeded({
          limit: failure.limit.name,
          max: failure.limit.max,
          position: Option.some(span.start),
        })
      : new InvalidEntity({ reference: `&${name};`, position: span.start, reason: failure.reason });
  }

  /** A fault in the replacement text of `name`, reported at the reference (positions inside it mean little). */
  private inside(
    name: string,
    span: Span,
    error: Extract<LexOutput, { _tag: "Fault" }>["error"],
  ): Failure {
    return P.isTagged(error, "LimitExceeded")
      ? new LimitExceeded({
          limit: error.limit,
          max: error.max,
          position: Option.some(span.start),
        })
      : new InvalidEntity({ reference: `&${name};`, position: span.start, reason: error.message });
  }

  /** A declaration in the replacement text of `name`: dropped when recovering. */
  private declaration(name: string, span: Span): Failure | null {
    return this.recover
      ? null
      : this.fail(name, span, {
          reason: "a declaration is not allowed in entity replacement text",
        });
  }

  private get(name: string, stack: ReadonlyArray<string>, span: Span): Expansion | Failure {
    const cached = MutableHashMap.get(this.cache, name);
    if (Option.isSome(cached)) {
      const over = this.dtd.charge(cached.value.charge);
      return over === null ? cached.value : this.fail(name, span, over);
    }
    const before = this.dtd.spent;
    const value = this.dtd.replacement(name, stack);
    if (!P.isString(value)) return this.fail(name, span, value);
    const lexer = new Lexer({
      mode: "xml",
      entities: this.entities,
      dtd: this.dtd,
      content: true,
      recover: this.recover,
    });
    lexer.push(value);
    const outputs = lexer.end();
    const events: Array<LexEvent> = [];
    const unbalanced = () =>
      this.fail(name, span, { reason: "replacement text is not balanced markup" });
    /** The start tags not yet closed, innermost last. */
    const open: Array<Extract<LexEvent, { _tag: "StartElement" }>> = [];
    /** Take one output of the replacement text; a failure ends the expansion. */
    const take = (o: LexOutput): Failure | null => {
      if (isFault(o)) return this.inside(name, span, o.error);
      if (isEntityReferenceEvent(o)) {
        const inner = this.get(o.name, [...stack, name], span);
        if (!("events" in inner)) return inner;
        events.push(...inner.events);
        return null;
      }
      if (isDoctypeEvent(o) || isXmlDeclarationEvent(o)) return this.declaration(name, span);
      if (isStartElementEvent(o) && !o.selfClosing) open.push(o);
      else if (isEndElementEvent(o) && open.pop() === undefined)
        return this.recover ? null : unbalanced();
      events.push(o);
      return null;
    };
    // The replacement text is lexed in full first (its tokens don't depend on
    // how they are taken), and `take` recurses into nested entities directly:
    // few stack frames per nesting level, so deep chains reach their depth
    // limit rather than overflow the stack.
    let failure: Failure | null = null;
    outputs.every((o) => {
      failure = take(o);
      return failure === null;
    });
    if (failure !== null) return failure;
    if (Arr.isReadonlyArrayNonEmpty(open)) {
      if (!this.recover) return unbalanced();
      events.push(
        ...Arr.map(Arr.reverse(open), (start): LexEvent => ({
          _tag: "EndElement",
          name: start.name,
          span: start.span,
        })),
      );
    }
    const expansion = { events, charge: this.dtd.spent - before };
    MutableHashMap.set(this.cache, name, expansion);
    return expansion;
  }
}

/**
 * Apply an element's declared attribute defaults and the normalization of
 * tokenized types. Each default counts the replacement text in it against the
 * expansion budget again, or a short tag could stand for any amount of it.
 */
export const applyDefaults = (
  dtd: Dtd,
  ev: Extract<LexEvent, { _tag: "StartElement" }>,
  position: () => Position,
): LexOutput => {
  const decls = dtd.attributes(ev.name);
  if (decls === undefined) return ev;
  const present = Arr.reduce(ev.attributes, MutableHashSet.empty<string>(), (names, a) =>
    MutableHashSet.add(names, a.name),
  );
  const attributes = ev.attributes.map((a) => {
    const decl = MutableHashMap.get(decls, a.name);
    return Option.isSome(decl) && decl.value.tokenized ? { ...a, value: collapse(a.value) } : a;
  });
  // Each declared default the element lacks, in declaration order (the first
  // declaration of a name wins).
  let charge = 0;
  MutableHashMap.forEach(decls, (d) => {
    if (d.value === null || MutableHashSet.has(present, d.name)) return;
    charge += d.charge;
    attributes.push({ name: unsafeAttrName(d.name), value: d.value, span: ev.span });
  });
  const limit = charge === 0 ? undefined : dtd.charge(charge)?.limit;
  return limit === undefined
    ? { ...ev, attributes }
    : {
        _tag: "Fault",
        error: new LimitExceeded({
          limit: limit.name,
          max: limit.max,
          position: Option.some(position()),
        }),
      };
};
