/**
 * The limits a parse runs under: the current {@link CurrentLimits}, which an
 * application sets once, overridden field by field by the call's own.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { CurrentLimits, type Limits } from "../Limits.ts";

/** `own` over `current` (`current` itself when the call sets none, so the common case allocates nothing). */
const merged = (current: Limits, own?: Partial<Limits>): Partial<Limits> =>
  own === undefined ? current : { ...current, ...own };

/** Run `transform` with the limits in effect: the current ones, overridden by `own`. */
export const withCurrentLimits = <A, E, R>(
  transform: (limits: Partial<Limits>) => Effect.Effect<A, E, R>,
  own?: Partial<Limits>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(CurrentLimits, (current) => transform(merged(current, own)));

/** {@link withCurrentLimits}, for a stream. */
export const withCurrentLimitsStream = <A, E, R>(
  transform: (limits: Partial<Limits>) => Stream.Stream<A, E, R>,
  own?: Partial<Limits>,
): Stream.Stream<A, E, R> =>
  Stream.unwrap(Effect.map(CurrentLimits, (current) => transform(merged(current, own))));
