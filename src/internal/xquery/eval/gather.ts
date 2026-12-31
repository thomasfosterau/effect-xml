/**
 * Loops that find out everything they need from the host at once.
 *
 * Evaluation stops at the first resource it lacks ({@link Suspend}) and runs
 * again once it is fetched, so a loop over `n` URIs that stopped at each one
 * would run `n` times. When a step of these loops stops, the steps after it
 * still run, only to learn what they need too, and the loop then asks for all
 * of it. Only loops that would run every step anyway are written this way: one
 * that can end early (`some`, say) must not fetch past its end.
 */
import * as HashMap from "effect/HashMap";
import * as Result from "effect/Result";
import { attempt, Suspend, suspending } from "./raise.ts";

/** How many steps may go by without a new request, beyond as many as the loop had run at the last one. */
const PATIENCE = 100;

/**
 * Ask for what the step at index `at` stopped for, and what the steps after
 * it need. `rest` runs those in order, each through its argument, while that
 * gives true.
 *
 * A step that raises an error ends the search: nothing past it is needed if
 * the error stands. So does a long run of steps that need nothing new; it is
 * bounded by the steps already run, so each rerun gets twice as far.
 */
export const gatherRest = (
  suspended: Suspend,
  at: number,
  rest: (run: (step: () => void) => boolean) => void,
): never => {
  let requests = suspended.requests;
  let index = at;
  let last = at;
  rest((step) => {
    index += 1;
    const outcome = attempt(step);
    if (Result.isFailure(outcome)) {
      if (!(outcome.failure instanceof Suspend)) return false;
      const known = HashMap.size(requests);
      requests = HashMap.union(requests, outcome.failure.requests);
      if (HashMap.size(requests) > known) last = index;
    }
    return index - last <= PATIENCE + last;
  });
  throw new Suspend(requests);
};

/** `items.map(f)`, gathering what every call needs. */
export const gatherMap = <A, B>(
  items: ReadonlyArray<A>,
  transform: (item: A, index: number) => B,
): Array<B> => {
  let at = 0;
  return suspending(
    () =>
      items.map((item, index) => {
        at = index;
        return transform(item, index);
      }),
    (suspended) =>
      gatherRest(suspended, at, (run) =>
        items.slice(at + 1).every((item, index) => run(() => transform(item, at + 1 + index))),
      ),
  );
};

/** `items.filter(f)`, gathering what every call needs. */
export const gatherFilter = <A>(
  items: ReadonlyArray<A>,
  transform: (item: A, index: number) => boolean,
): Array<A> => {
  const kept = gatherMap(items, transform);
  return items.filter((_, index) => kept[index]);
};
