/**
 * Orders shared by the XML writer and canonicalization.
 */
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import type { XmlAttribute } from "../Xml/Node.ts";

const surrogate = /[\ud800-\udfff]/;

const byCodePoint = Order.mapInput(Order.Array(Order.Number), (s: string) =>
  Array.from(s, (c) => c.codePointAt(0) ?? 0),
);

/** Strings by Unicode code point, where `Order.String` compares UTF-16 code units. */
const codePoints: Order.Order<string> = Order.make((a, b) =>
  surrogate.test(a) || surrogate.test(b) ? byCodePoint(a, b) : Order.String(a, b),
);

/** Entries by key: namespace declarations by prefix (`""` first, for the default namespace). */
export const byKey: Order.Order<readonly [string, string]> = Order.mapInput(
  codePoints,
  ([key]: readonly [string, string]) => key,
);

/** Attributes by namespace URI (none first), then local name (Canonical XML §2.2). */
export const byNamespaceThenLocal: Order.Order<XmlAttribute> = Order.combine(
  Order.mapInput(codePoints, (a: XmlAttribute) => Option.getOrElse(a.name.namespace, () => "")),
  Order.mapInput(codePoints, (a: XmlAttribute) => a.name.local),
);
