/**
 * Matching XML Schema regular expressions in time linear in the value.
 *
 * The expressions denote regular languages, so a value is read once through
 * an automaton built as far as values need it: a backtracking `RegExp` takes
 * exponential time on patterns as plain as `([a-z]+-?)*`.
 */
import * as Array from "effect/Array";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";

/** A parsed expression. A class is the source of a `v`-flag `RegExp` that matches one character. */
export type Pattern =
  | { readonly kind: "class"; readonly source: string }
  | { readonly kind: "seq"; readonly items: ReadonlyArray<Pattern> }
  | { readonly kind: "alt"; readonly options: ReadonlyArray<Pattern> }
  | {
      readonly kind: "repeat";
      readonly body: Pattern;
      readonly min: number;
      /** `Infinity` when there is none. */
      readonly max: number;
    };

/** What is left to match: an interned expression, so equal ones are one node. */
type Node =
  | { readonly kind: "empty"; readonly id: number }
  | { readonly kind: "class"; readonly id: number; readonly index: number }
  | { readonly kind: "seq"; readonly id: number; readonly first: Node; readonly rest: Node }
  | { readonly kind: "alt"; readonly id: number; readonly options: ReadonlyArray<Node> }
  | {
      readonly kind: "repeat";
      readonly id: number;
      /** Never matches the empty string. */
      readonly body: Node;
      readonly min: number;
      readonly max: number;
    };

/** An expression as nodes: all it matches, and all but the empty string. */
interface Compiled {
  readonly node: Node;
  readonly nonEmpty: Node;
  readonly nullable: boolean;
}

/** Characters no class of the pattern tells apart. */
interface Symbol {
  readonly index: number;
  readonly classes: ReadonlySet<number>;
}

/** A state of the automaton: what may follow, as the characters that lead on and what is left after each. */
interface State {
  readonly accepts: boolean;
  /** Nothing that may follow is a match. */
  readonly dead: boolean;
  readonly classes: ReadonlyArray<number>;
  readonly rests: ReadonlyArray<Node>;
  /** The state after each symbol, by index, as far as known. */
  readonly next: Array<State | undefined>;
}

/** How much of the automaton (its states' sizes, and nodes) and how many characters' symbols are kept. */
const MAX_AUTOMATON = 100_000;
const MAX_SYMBOLS = 10_000;

const EMPTY: Node = { kind: "empty", id: 0 };
/** Matches nothing. */
const NOTHING: Node = { kind: "alt", id: 1, options: [] };

const nodeKey = (node: Node): string => {
  switch (node.kind) {
    case "empty":
      return "e";
    case "class":
      return `c${node.index}`;
    case "seq":
      return `s${node.first.id},${node.rest.id}`;
    case "alt":
      return `a${node.options.map((option) => option.id).join(",")}`;
    default:
      return `r${node.body.id},${node.min},${node.max}`;
  }
};

const byClass = Order.combine(
  Order.mapInput(Order.Number, ([index]: readonly [number, Node]) => index),
  Order.mapInput(Order.Number, ([, rest]: readonly [number, Node]) => rest.id),
);

/** A pattern's automaton. */
class Matcher {
  /** The tests of the classes that are not single characters, and their indices. */
  private readonly tests: ReadonlyArray<readonly [number, RegExp]>;
  /** The indices of the classes that are, by code point. */
  private readonly literals: ReadonlyMap<number, number>;

  /** The pattern's own nodes. */
  private own: ReadonlyMap<string, Node> = new Map();
  /** The nodes matching has made since the automaton was last dropped. */
  private made = new Map<string, Node>();
  private ids = 2;
  private readonly root: Node;

  private states = new Map<string, State>();
  private size = 0;
  private start: State;

  private readonly symbols = new Map<string, Symbol>();
  private symbolOf = new Map<number, Symbol>();
  /** {@link symbolOf} for ASCII. */
  private readonly ascii: Array<Symbol | undefined> = Array.makeBy(128, () => undefined);

  /** Throws a `SyntaxError` for a class the platform's `RegExp` does not take (see {@link matcher}). */
  constructor(pattern: Pattern) {
    const indices = new Map<string, number>();
    this.root = this.compile(pattern, indices).node;
    this.own = this.made;
    this.made = new Map();
    const literals = new Map<number, number>();
    const tests: Array<readonly [number, RegExp]> = [];
    for (const [source, index] of indices) {
      const literal = /^\\u\{([0-9a-f]+)\}$/.exec(source);
      if (literal === null) tests.push([index, new RegExp(`^(?:${source})$`, "v")]);
      else literals.set(parseInt(literal[1] ?? "", 16), index);
    }
    this.tests = tests;
    this.literals = literals;
    this.start = this.closure([this.root]);
  }

  /** Whether the whole of `value` matches. */
  test(value: string): boolean {
    let state = this.start;
    for (let index = 0; index < value.length; index++) {
      const cp = value.codePointAt(index) ?? 0;
      if (cp > 0xffff) index++;
      const symbol = (cp < 128 ? this.ascii[cp] : this.symbolOf.get(cp)) ?? this.symbol(cp);
      state = state.next[symbol.index] ?? this.step(state, symbol);
      if (state.dead) return false;
    }
    return state.accepts;
  }

  private symbol(cp: number): Symbol {
    const codePoint = String.fromCodePoint(cp);
    const classes = this.tests.flatMap(([index, regex]) => (regex.test(codePoint) ? [index] : []));
    const literal = this.literals.get(cp);
    if (literal !== undefined) classes.push(literal);
    const key = classes.join(",");
    const symbol = this.symbols.get(key) ?? {
      index: this.symbols.size,
      classes: new Set(classes),
    };
    this.symbols.set(key, symbol);
    if (cp < 128) this.ascii[cp] = symbol;
    else {
      if (this.symbolOf.size >= MAX_SYMBOLS) this.symbolOf = new Map();
      this.symbolOf.set(cp, symbol);
    }
    return symbol;
  }

  private step(state: State, symbol: Symbol): State {
    const rests = state.rests.filter((_, index) => symbol.classes.has(state.classes[index] ?? -1));
    const full = this.size + this.made.size > MAX_AUTOMATON;
    if (full) this.drop(rests);
    const next = this.closure(rests);
    // (After a drop, nothing kept leads to `state`.)
    if (full) this.start = this.closure([this.root]);
    else state.next[symbol.index] = next;
    return next;
  }

  /** Forget the automaton, but for the nodes in `rests`: matching goes on from them. */
  private drop(rests: ReadonlyArray<Node>): void {
    this.states = new Map();
    this.size = 0;
    this.made = new Map();
    // A node made while matching is a sequence of the pattern's own nodes and
    // repeats, ending in another such node.
    for (const rest of rests) {
      for (let currentRest = rest; !this.known(currentRest);) {
        this.made.set(nodeKey(currentRest), currentRest);
        if (currentRest.kind !== "seq") break;
        if (!this.known(currentRest.first))
          this.made.set(nodeKey(currentRest.first), currentRest.first);
        currentRest = currentRest.rest;
      }
    }
  }

  private known(node: Node): boolean {
    const key = nodeKey(node);
    return node.id < 2 || this.own.has(key) || this.made.has(key);
  }

  /** What `head` then `rest` may be instead, before a character is read. */
  private unfold(head: Node, rest: Node): ReadonlyArray<Node> {
    switch (head.kind) {
      case "seq":
        return [this.seq(head.first, this.seq(head.rest, rest))];
      case "alt":
        return head.options.map((option) => this.seq(option, rest));
      case "repeat": {
        const more = this.repeat(head.body, Math.max(head.min - 1, 0), head.max - 1);
        const once = this.seq(head.body, this.seq(more, rest));
        return head.min === 0 ? [once, rest] : [once];
      }
      default:
        return [];
    }
  }

  /** The state in which any of `nodes` is left to match. */
  private closure(nodes: ReadonlyArray<Node>): State {
    const seen = new Set<Node>(nodes);
    const edges: Array<readonly [number, Node]> = [];
    const pending = [...nodes];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      const head = node.kind === "seq" ? node.first : node;
      const rest = node.kind === "seq" ? node.rest : EMPTY;
      if (head.kind === "class") edges.push([head.index, rest]);
      for (const next of this.unfold(head, rest)) {
        if (seen.has(next)) continue;
        seen.add(next);
        pending.push(next);
      }
    }
    const accepts = seen.has(EMPTY);
    const sorted = Array.sort(edges, byClass);
    const key = `${accepts ? "+" : "-"}${sorted.map(([code, node]) => `${code}:${node.id}`).join(",")}`;
    const known = this.states.get(key);
    if (known !== undefined) return known;
    const state: State = {
      accepts,
      dead: !accepts && Array.isReadonlyArrayEmpty(sorted),
      classes: sorted.map(([code]) => code),
      rests: sorted.map(([, node]) => node),
      next: [],
    };
    this.states.set(key, state);
    this.size += 1 + edges.length;
    return state;
  }

  // Nodes ---------------------------------------------------------------------

  /** `node`, or the equal one there is. */
  private intern(node: Node): Node {
    const key = nodeKey(node);
    const known = this.made.get(key) ?? this.own.get(key);
    if (known !== undefined) return known;
    this.ids++;
    this.made.set(key, node);
    return node;
  }

  private seq(first: Node, rest: Node): Node {
    if (first === EMPTY) return rest;
    if (rest === EMPTY) return first;
    if (first === NOTHING || rest === NOTHING) return NOTHING;
    return this.intern({ kind: "seq", id: this.ids, first, rest });
  }

  private alt(options: ReadonlyArray<Node>): Node {
    const some = [...new Set(options)].filter((node) => node !== NOTHING);
    const [first, second] = some;
    return first === undefined || second === undefined
      ? (first ?? NOTHING)
      : this.intern({ kind: "alt", id: this.ids, options: some });
  }

  private repeat(body: Node, min: number, max: number): Node {
    if (max <= 0) return EMPTY;
    if (body === NOTHING) return min === 0 ? EMPTY : NOTHING;
    return min === 1 && max === 1
      ? body
      : this.intern({ kind: "repeat", id: this.ids, body, min, max });
  }

  private compile(pattern: Pattern, indices: Map<string, number>): Compiled {
    switch (pattern.kind) {
      case "class": {
        const index = indices.get(pattern.source) ?? indices.size;
        indices.set(pattern.source, index);
        const node = this.intern({ kind: "class", id: this.ids, index });
        return { node, nonEmpty: node, nullable: false };
      }
      case "seq":
        return this.compileSeq(pattern.items.map((item) => this.compile(item, indices)));
      case "alt": {
        const options = pattern.options.map((option) => this.compile(option, indices));
        const nullable = options.some((option) => option.nullable);
        const node = this.alt(options.map((option) => option.node));
        return {
          node,
          nonEmpty: nullable ? this.alt(options.map((option) => option.nonEmpty)) : node,
          nullable,
        };
      }
      default:
        return this.compileRepeat(this.compile(pattern.body, indices), pattern.min, pattern.max);
    }
  }

  private compileSeq(items: ReadonlyArray<Compiled>): Compiled {
    const nullable = items.every((item) => item.nullable);
    // From the last item back: it, or something after it, is not empty.
    let node = EMPTY;
    let nonEmpty = NOTHING;
    for (const item of items.toReversed()) {
      if (nullable) nonEmpty = this.alt([this.seq(item.nonEmpty, node), nonEmpty]);
      node = this.seq(item.node, node);
    }
    return { node, nonEmpty: nullable ? nonEmpty : node, nullable };
  }

  /**
   * A repetition that matches nothing adds nothing, so none has to be read:
   * the ones that are read each take a character.
   */
  private compileRepeat(item: Compiled, atLeast: number, max: number): Compiled {
    const body = item.nonEmpty;
    const min = item.nullable ? 0 : atLeast;
    const node = this.repeat(body, min, max);
    if (max === 0) return { node, nonEmpty: NOTHING, nullable: true };
    if (min > 0) return { node, nonEmpty: node, nullable: false };
    return { node, nonEmpty: this.seq(body, this.repeat(body, 0, max - 1)), nullable: true };
  }
}

/** Whether a pattern matches the whole of a value, or why the platform can't match one of its classes. */
export const matcher = (pattern: Pattern): Result.Result<Predicate.Predicate<string>, string> =>
  Result.try({
    try: () => {
      const automaton = new Matcher(pattern);
      return (value: string) => automaton.test(value);
    },
    catch: String,
  });
