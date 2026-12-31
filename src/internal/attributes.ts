/**
 * Resolving a start tag's attributes into DOM attributes, shared by the XML
 * tree builder and streaming selection.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { DuplicateAttribute, type SaxError, type UnboundNamespacePrefix } from "../Error.ts";
import type { QName, TagName } from "../Name.ts";
import type { Span } from "../Position.ts";
import type { Attribute } from "../Sax.ts";
import type { XmlAttribute } from "../Xml/Node.ts";
import * as Nodes from "./nodes.ts";

/**
 * Up to this many attributes, a repeated name is found by scanning the names
 * seen: cheaper than hashing each one. Past it, a set keeps the check linear
 * in the number of attributes.
 */
const SCAN_LIMIT = 8;

/** Record `key` among the names `seen`; whether it is new. */
const added = (seen: Array<string> | Set<string>, key: string): boolean => {
  if (Array.isArray(seen)) {
    if (seen.includes(key)) return false;
    seen.push(key);
    return true;
  }
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
};

const duplicate = (element: TagName, attribute: Attribute): DuplicateAttribute =>
  new DuplicateAttribute({ element, attribute: attribute.name, position: attribute.span.start });

const noAttributes: ReadonlyArray<XmlAttribute> = [];

/**
 * The attributes of the element `element`, each name resolved by `resolve`
 * (a name, or the error that it can't be resolved). No two may have the
 * same name, nor the same expanded name once resolved (Namespaces in XML 1.0
 * §6.3: `a:x` and `b:x` with `a` and `b` bound to one URI). In document
 * order, the first duplicate or failed resolution is the error returned.
 * A loop, run once per start tag, without a closure, `Option` or `Result`
 * per attribute.
 */
export const resolveAttributes = (
  element: TagName,
  attributes: ReadonlyArray<Attribute>,
  resolve: (name: string, at: Span) => QName | UnboundNamespacePrefix,
): ReadonlyArray<XmlAttribute> | DuplicateAttribute | UnboundNamespacePrefix => {
  if (Array.isReadonlyArrayEmpty(attributes)) return noAttributes;
  const list: Array<XmlAttribute> = [];
  const seen: Array<string> | Set<string> = attributes.length > SCAN_LIMIT ? new Set() : [];
  for (const attribute of attributes) {
    if (!added(seen, attribute.name)) return duplicate(element, attribute);
    const name = resolve(attribute.name, attribute.span);
    if (Predicate.isTagged(name, "UnboundNamespacePrefix")) return name;
    // Only a prefixed name can share its expanded name with an earlier one
    // spelt differently. Its key goes with the raw names: it has a space,
    // which no name has, so the two never collide.
    const namespace = name.namespace;
    if (
      Option.isSome(name.prefix) &&
      Option.isSome(namespace) &&
      !added(seen, `${namespace.value} ${name.local}`)
    )
      return duplicate(element, attribute);
    list.push(Nodes.attribute(name, attribute.value));
  }
  return list;
};

/** Whether {@link resolveAttributes} resolved the attributes (rather than failing). */
export const isResolved = (
  result: ReadonlyArray<XmlAttribute> | SaxError,
): result is ReadonlyArray<XmlAttribute> => Array.isArray(result);
