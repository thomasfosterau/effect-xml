/**
 * The constraints of Namespaces in XML 1.0 that go beyond binding prefixes
 * (§3, §5, §7), checked where namespaces are resolved: by the XML tree
 * builder (with `namespaces: true`) and by streaming selection. The lexer
 * leaves them alone, since with namespace processing off these documents
 * are well-formed.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import { InvalidNamespace } from "../Error.ts";
import { Namespaces } from "../Name.ts";
import type { Span } from "../Position.ts";
import type { Attribute } from "../Sax.ts";
import { declaredNames } from "./dtd.ts";
import { isQName } from "./names.ts";

const invalid = (name: string, reason: string, at: Span): Option.Option<InvalidNamespace> =>
  Option.some(new InvalidNamespace({ invalidName: name, reason, position: at.start }));

/** A start tag's name is a `QName`, without the reserved `xmlns` prefix (§3). */
const checkElementName = (name: string, at: Span): Option.Option<InvalidNamespace> => {
  if (!isQName(name))
    return invalid(name, "a colon may only separate a prefix from a local name", at);
  if (name.startsWith("xmlns:")) return invalid(name, "no element may have the prefix xmlns", at);
  return Option.none();
};

/** `xmlns="…"`: neither reserved namespace can be the default (§3). */
const checkDefault = (attribute: Attribute): Option.Option<InvalidNamespace> =>
  attribute.value === Namespaces.xml || attribute.value === Namespaces.xmlns
    ? invalid(attribute.name, `${attribute.value} can't be the default namespace`, attribute.span)
    : Option.none();

/**
 * `xmlns:prefix="…"`: the reserved prefixes and namespaces (§3), and in XML
 * 1.0 no undeclaring a prefix (§5: `xmlns:p=""` is XML 1.1's).
 */
const checkPrefixed = (
  attribute: Attribute,
  prefix: string,
  unbinding: boolean,
): Option.Option<InvalidNamespace> => {
  const fail = (reason: string) => invalid(attribute.name, reason, attribute.span);
  if (prefix === "xmlns") return fail("the xmlns prefix can't be declared");
  if (prefix === "xml")
    return attribute.value === Namespaces.xml
      ? Option.none()
      : fail(`the xml prefix can only be bound to ${Namespaces.xml}`);
  if (attribute.value === Namespaces.xml || attribute.value === Namespaces.xmlns)
    return fail(`no other prefix can be bound to ${attribute.value}`);
  if (attribute.value === "" && !unbinding) return fail("a prefix can't be undeclared in XML 1.0");
  return Option.none();
};

/**
 * An attribute's name is a `QName`, and if it declares a namespace, the
 * declaration is allowed.
 */
const checkAttribute = (
  attribute: Attribute,
  unbinding: boolean,
): Option.Option<InvalidNamespace> => {
  // The common case, an unprefixed name other than xmlns, has nothing to check.
  if (!attribute.name.includes(":"))
    return attribute.name === "xmlns" ? checkDefault(attribute) : Option.none();
  if (!isQName(attribute.name))
    return invalid(
      attribute.name,
      "a colon may only separate a prefix from a local name",
      attribute.span,
    );
  return attribute.name.startsWith("xmlns:")
    ? checkPrefixed(attribute, attribute.name.slice(6), unbinding)
    : Option.none();
};

/**
 * The namespace constraints on a start tag: its name, then each attribute in
 * order. The first violation is returned. `unbinding` allows `xmlns:p=""`
 * (an XML 1.1 document).
 */
export const checkStartTag = (
  name: string,
  attributes: ReadonlyArray<Attribute>,
  at: Span,
  unbinding: boolean,
): Option.Option<InvalidNamespace> => {
  const element = checkElementName(name, at);
  if (Option.isSome(element)) return element;
  // Once per start tag: a loop, without a closure per call.
  for (const value of attributes) {
    const attribute = checkAttribute(value, unbinding);
    if (Option.isSome(attribute)) return attribute;
  }
  return Option.none();
};

/** A processing instruction target, entity or notation name has no colon (§7). */
export const checkNoColon = (
  name: string,
  what: string,
  at: Span,
): Option.Option<InvalidNamespace> =>
  name.includes(":") ? invalid(name, `${what} can't contain a colon`, at) : Option.none();

/**
 * The first entity or notation name with a colon in a DOCTYPE's internal
 * subset (§7). The subset is parsed again only if it has a colon at all.
 */
export const checkSubset = (subset: string, at: Span): Option.Option<InvalidNamespace> =>
  subset.includes(":")
    ? Array.findFirst(declaredNames(subset), (name) =>
        checkNoColon(name, "an entity or notation name", at),
      )
    : Option.none();
