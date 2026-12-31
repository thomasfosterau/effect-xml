/**
 * Copying part of an array out at its exact length, for arrays that survive:
 * the XML tree builder's attributes and children of an element.
 */

/**
 * `items[from, to)` (at least one item) as an array of its own. Most are
 * short, and those are array literals: V8 sees that the arrays of a
 * document survive and allocates a literal's straight into the old
 * generation, where a `slice` is copied out of the young one at each
 * collection. (For arrays that don't survive, a `slice` is as cheap.)
 */
export const exactly = <A>(items: ReadonlyArray<A>, from: number, to: number): ReadonlyArray<A> => {
  const firstItem = items[from];
  const secondItem = items[from + 1];
  const thirdItem = items[from + 2];
  const difference = to - from;
  if (difference > 3 || firstItem === undefined) return items.slice(from, to);
  if (difference === 1) return [firstItem];
  if (secondItem === undefined) return items.slice(from, to);
  if (difference === 2) return [firstItem, secondItem];
  return thirdItem === undefined ? items.slice(from, to) : [firstItem, secondItem, thirdItem];
};
