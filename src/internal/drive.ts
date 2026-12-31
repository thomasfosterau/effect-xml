/**
 * The lexer's drive loop.
 *
 * Every driver pulls the lexer one token at a time and reacts to each output
 * before the next token is read (the HTML tree builder switches raw text off
 * inside foreign content; the SAX layer stops at a resource limit). This runs
 * once per token of every document, so it is a plain loop: an `Array.unfold`
 * here allocates per token and measurably slows every parser.
 */

/**
 * Pull batches until `pull` returns `null`, handing each item to `transform` in order;
 * stop at the first item `transform` returns `false` for, or after a whole batch
 * once `full` returns `true`. Returns whether `pull` ran dry.
 */
export const drive = <A>(
  pull: () => ReadonlyArray<A> | null,
  transform: (item: A) => boolean,
  full?: () => boolean,
): boolean => {
  for (let batch = pull(); batch !== null; batch = pull()) {
    for (const item of batch) if (!transform(item)) return false;
    if (full !== undefined && full()) return false;
  }
  return true;
};
