/**
 * The spans the public entry points open. They capture no stack trace: the
 * span's name says which entry point it is, and capturing one on every call
 * would double the cost of parsing a small document.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

const noStack = { captureStackTrace: false } as const;

/** A span named `name` around an entry point's effect. */
export const traced = (name: string) => Effect.withSpan(name, undefined, noStack);

/** A span named `name` around an entry point's stream. */
export const tracedStream = (name: string) => Stream.withSpan(name, noStack);
