/**
 * The dynamic context of an evaluation, from the host's options: the
 * external variables' values, the current dateTime (from the `Clock` unless
 * given), the implicit timezone, the default language and the environment variables.
 */
import * as BigDecimal from "effect/BigDecimal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Record from "effect/Record";
import { CurrentLimits } from "../../../Limits.ts";
import type { Item, Sequence } from "../item.ts";
import { AtomicTypes } from "../types.ts";
import { xmlParser } from "./parseXml.ts";
import { Resources, type Dynamic } from "./runtime.ts";
import { formatParts, partsAt } from "./temporal.ts";

/** What the host sets of the dynamic context (`XQuery.EvaluateOptions` but the context item and compile options). */
export interface DynamicOptions {
  readonly variables?: Readonly<Record<string, Sequence | Item>>;
  readonly implicitTimezone?: number;
  readonly environment?: Readonly<Record<string, string>>;
  readonly currentDateTime?: Date;
  readonly defaultLanguage?: string;
  readonly dtd?: "ignore" | "internal";
  readonly maxCallDepth?: number;
}

/** Default maximum depth of active user function calls. */
export const defaultMaxCallDepth = 1000;

const clarkKey = (name: string): string => (name.startsWith("{") ? name : `{}${name}`);

const isSequence = (value: Sequence | Item): value is Sequence => Array.isArray(value);

/** The current dateTime in the implicit timezone, as a lexical `xs:dateTimeStamp`. */
const nowIn = (millis: number, tz: number): string =>
  formatParts(
    AtomicTypes.dateTimeStamp,
    partsAt(BigDecimal.make(BigInt(Math.round(millis)), 3), tz),
  );

/** The dynamic context for `options`, with `initialContext` as the context item; `canFetch` when the host has a resolver. */
export const dynamicContext = (
  options: DynamicOptions,
  initialContext: Item | undefined,
  canFetch: boolean,
): Effect.Effect<Omit<Dynamic, "globals">> =>
  Effect.zipWith(
    options.currentDateTime === undefined
      ? Clock.currentTimeMillis
      : Effect.succeed(options.currentDateTime.getTime()),
    CurrentLimits,
    (millis, limits) => {
      const tz = options.implicitTimezone ?? 0;
      return {
        externals: HashMap.fromIterable(
          Record.toEntries(options.variables ?? {}).map(
            ([key, value]): readonly [string, Sequence] => [
              clarkKey(key),
              isSequence(value) ? value : [value],
            ],
          ),
        ),
        initialContext,
        resources: new Resources(canFetch, xmlParser(limits, options.dtd ?? "ignore")),
        currentDateTime: nowIn(millis, tz),
        implicitTimezone: tz,
        defaultLanguage: options.defaultLanguage ?? "en",
        environment: options.environment ?? {},
        maxCallDepth: options.maxCallDepth ?? defaultMaxCallDepth,
        callDepth: 0,
      };
    },
  );
