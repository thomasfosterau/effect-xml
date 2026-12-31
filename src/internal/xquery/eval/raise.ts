/**
 * The evaluator's one exception boundary.
 *
 * Evaluation is synchronous and deeply nested (an expression's code calls its
 * operands' code), and almost every step can fail with a dynamic or type
 * error. Threading a `Result` through every call allocated a wrapper per
 * item and made every caller branch on it; instead the evaluator throws the
 * {@link XQueryError} where it is raised and {@link attempt} turns it back
 * into a value at the boundary, once per evaluation (and once per call of a
 * function item from outside). A plain `try` costs nothing on the path that
 * doesn't throw, as in `internal/unwind.ts`.
 *
 * Besides errors, evaluation can stop to ask for a resource (a document, a
 * collection, a text) the host must fetch with an effect: it throws a
 * {@link Suspend}, the caller fetches the resource and evaluates again with
 * it cached. Evaluation is deterministic, so the rerun reaches the same
 * point and finds the resource. A loop asks for all its steps' resources at
 * once (`gather.ts`), so it does not run again for each.
 */
import * as Option from "effect/Option";
import * as HashMap from "effect/HashMap";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { QName } from "../../../Name.ts";
import { ImplementationNamespace, XQueryError, xqueryError } from "../../../XQuery/Error.ts";

const isXQueryError = Schema.is(XQueryError);

/** A resource evaluation needs from the host before it can go on. */
export interface ResourceRequest {
  readonly kind: "document" | "collection" | "text";
  /** The absolute URI (`""` for the default collection). */
  readonly uri: string;
  /** The encoding asked for, for a text. */
  readonly encoding: string | undefined;
}

/** Where a resource is cached. */
export const resourceKey = (request: ResourceRequest): string =>
  `${request.kind} ${request.encoding ?? ""} ${request.uri}`;

/** Thrown to stop evaluation until the host has fetched some resources. */
export class Suspend {
  /** What to fetch, by {@link resourceKey}. */
  readonly requests: HashMap.HashMap<string, ResourceRequest>;

  constructor(requests: HashMap.HashMap<string, ResourceRequest>) {
    this.requests = requests;
  }

  /** A request for one resource. */
  static for(request: ResourceRequest): Suspend {
    return new Suspend(HashMap.make([resourceKey(request), request]));
  }
}

/** The URIs evaluation stopped for, for an error message. */
export const urisOf = (suspended: Suspend): string =>
  Array.from(HashMap.values(suspended.requests), (resourceRequest) => resourceRequest.uri).join(
    ", ",
  );

/** `error`, given `offset` when it has none of its own. */
const withOffset = (error: XQueryError, offset: number | undefined): XQueryError =>
  error.offset !== undefined || offset === undefined
    ? error
    : new XQueryError({
        code: error.code,
        description: error.description,
        offset,
        value: error.value,
      });

/** Fail evaluation with an error the specifications define, by its local name. */
export const raise = (code: string, description: string, offset?: number): never => {
  throw xqueryError(code, description, offset);
};

/** Fail evaluation with `error`, positioned at `offset` if it has no position yet. */
export const raiseError = (error: XQueryError, offset?: number): never => {
  throw withOffset(error, offset);
};

/** Fail evaluation because the evaluator does not implement `what` yet. */
export const notImplemented = (what: string, offset?: number): never => {
  throw new XQueryError({
    code: new QName({
      prefix: Option.none(),
      local: "NotImplemented",
      namespace: Option.some(ImplementationNamespace),
    }),
    description: `${what} is not implemented yet`,
    offset,
  });
};

/** A `Result`'s success, or evaluation fails with its error (positioned at `offset`). */
export const unwrap = <A>(result: Result.Result<A, XQueryError>, offset?: number): A =>
  Result.isSuccess(result) ? result.success : raiseError(result.failure, offset);

/**
 * Run evaluation code inside the boundary: its value, the {@link XQueryError}
 * it raised, or the {@link Suspend} asking for a resource. A query that
 * recurses deeper than the JavaScript stack allows fails with
 * `err:XPDY0130` (an implementation limit) instead of crashing.
 */
export const attempt = <A>(run: () => A): Result.Result<A, XQueryError | Suspend> => {
  try {
    return Result.succeed(run());
  } catch (error) {
    if (isXQueryError(error) || error instanceof Suspend) return Result.fail(error);
    // The engine's own call stack ran out: V8/JSC throw RangeError,
    // SpiderMonkey throws a non-standard InternalError.
    const overflow = (): boolean => {
      if (error instanceof RangeError && error.message.includes("call stack")) return true;
      if (!Predicate.isObject(error)) return false;
      const name = error.name;
      const message = error.message;
      return (
        name === "InternalError" &&
        Predicate.isString(message) &&
        /too much recursion/i.test(message)
      );
    };
    if (overflow()) return Result.fail(xqueryError("XPDY0130", "the query recursed too deeply"));
    throw error;
  }
};

/** The call-depth fields of the dynamic context. */
export interface CallDepth {
  readonly maxCallDepth: number;
  callDepth: number;
}

/** Run a user function body inside the call-depth limit, failing with `err:XPDY0130` past it. */
export const withCall = <A>(dyn: CallDepth, offset: number | undefined, run: () => A): A => {
  if (dyn.callDepth >= dyn.maxCallDepth)
    raise("XPDY0130", `the query recursed deeper than ${dyn.maxCallDepth} calls`, offset);
  dyn.callDepth += 1;
  try {
    return run();
  } finally {
    dyn.callDepth -= 1;
  }
};

/** {@link attempt} where no resource can be fetched: a {@link Suspend} becomes `err:FODC0002`. */
export const attemptSync = <A>(run: () => A): Result.Result<A, XQueryError> =>
  Result.mapError(attempt(run), (entry) =>
    entry instanceof Suspend
      ? xqueryError("FODC0002", `${urisOf(entry)} cannot be fetched outside an evaluation`)
      : entry,
  );

/** `run`'s value, or `handle`'s if it raises an {@link XQueryError} (a {@link Suspend} still stops evaluation). */
export const catching = <A>(run: () => A, handle: (error: XQueryError) => A): A => {
  try {
    return run();
  } catch (error) {
    if (isXQueryError(error)) return handle(error);
    throw error;
  }
};

/** `run`'s value, or `handle`'s if it stops for resources. */
export const suspending = <A>(run: () => A, handle: (suspended: Suspend) => A): A => {
  try {
    return run();
  } catch (error) {
    if (error instanceof Suspend) return handle(error);
    throw error;
  }
};

/** Whether `run` completes without an {@link XQueryError}. */
export const succeeds = (run: () => void): boolean =>
  catching(
    () => {
      run();
      return true;
    },
    () => false,
  );

/** `run`'s value, or `fallback` if it raises an {@link XQueryError}. */
export const orElse = <A>(run: () => A, fallback: A): A => catching(run, () => fallback);
