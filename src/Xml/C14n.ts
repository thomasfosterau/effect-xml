/**
 * Exclusive XML Canonicalization 1.0 (https://www.w3.org/TR/xml-exc-c14n/).
 *
 * Canonical form gives one byte sequence per logical document, which is what
 * a digital signature (XML-DSig, OOXML and ODF package signatures, XAdES)
 * digests, and what RDF/XML uses as the lexical form of
 * `rdf:parseType="Literal"`. In the exclusive variant a subtree is rendered
 * without its ancestors' context: an element declares just the namespaces it
 * visibly uses (its own prefix and its attributes'), unless an output ancestor
 * already declared the same binding.
 *
 * Moved from effect-rdfxml. The InclusiveNamespaces PrefixList is not
 * supported (it is always empty).
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Iterable from "effect/Iterable";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { Namespaces, type QName } from "../Name.ts";
import { byKey, byNamespaceThenLocal } from "../internal/order.ts";
import { isEnter, preorder } from "../internal/tree.ts";
import { XmlDocument, type XmlElement, type XmlNode } from "./Node.ts";

const isXmlDocument = Schema.is(XmlDocument);

/**
 * Options for {@link exclusive}.
 *
 * @since 0.1.0
 * @category options
 */
export interface C14nOptions {
  /** Keep comments ("with comments"); default `false`. */
  readonly comments?: boolean;
}

/**
 * Escape character data as Canonical XML does.
 *
 * @since 0.1.0
 * @category canonicalization
 */
export const escapeText = (value: string): string =>
  value.replace(/[&<>\r]/g, (character) =>
    character === "&" ? "&amp;" : character === "<" ? "&lt;" : character === ">" ? "&gt;" : "&#xD;",
  );

/**
 * Escape an attribute value as Canonical XML does.
 *
 * @since 0.1.0
 * @category canonicalization
 */
export const escapeAttribute = (value: string): string =>
  value.replace(/[&<"\t\n\r]/g, (character) =>
    character === "&"
      ? "&amp;"
      : character === "<"
        ? "&lt;"
        : character === '"'
          ? "&quot;"
          : character === "\t"
            ? "&#x9;"
            : character === "\n"
              ? "&#xA;"
              : "&#xD;",
  );

/** Namespace declarations: prefix (`""` for the default namespace) to URI. */
type Bindings = HashMap.HashMap<string, string>;

const isElement = (node: XmlNode): node is XmlElement => Predicate.isTagged(node, "XmlElement");

const isXmlns = (name: QName): boolean =>
  Option.contains(name.namespace, Namespaces.xmlns) ||
  Option.match(name.prefix, {
    onNone: () => name.local === "xmlns",
    onSome: (prefix) => prefix === "xmlns",
  });

const orEmpty = (value: Option.Option<string>): string => Option.getOrElse(value, () => "");

/**
 * Canonicalize nodes (each with all its descendants, none of its ancestors).
 * A document's top-level nodes are separated by line feeds, as Canonical XML
 * requires; its declaration and DOCTYPE are not part of the canonical form.
 */
/** A node's own canonical markup (all of a leaf, an element's start tag). */
const render = (node: XmlNode, scopes: Array<Bindings>, comments: boolean): string =>
  Match.valueTags(node, {
    XmlText: (xmlText) => escapeText(xmlText.data),
    XmlCData: (xmlCData) => escapeText(xmlCData.data),
    XmlComment: (xmlComment) => (comments ? `<!--${xmlComment.data}-->` : ""),
    XmlProcessingInstruction: (pi) =>
      pi.data === "" ? `<?${pi.target}?>` : `<?${pi.target} ${pi.data}?>`,
    XmlElement: (xmlElement) => {
      const rendered = scopes.at(-1) ?? HashMap.empty();
      const attributes = xmlElement.attributes.filter((attribute) => !isXmlns(attribute.name));
      // The namespaces this element visibly uses: its own prefix (or the
      // default namespace) and its attributes' prefixes.
      const utilized = HashMap.remove(
        Array.reduce(
          attributes,
          HashMap.make([
            orEmpty(xmlElement.name.prefix),
            orEmpty(xmlElement.name.namespace),
          ] as const),
          (used, attribute) =>
            Option.isSome(attribute.name.prefix) && attribute.name.prefix.value !== "xml"
              ? HashMap.set(used, attribute.name.prefix.value, orEmpty(attribute.name.namespace))
              : used,
        ),
        "xml",
      );
      const decls = Array.sort(
        Array.filter(
          Array.fromIterable(utilized),
          ([path, uri]) => Option.getOrElse(HashMap.get(rendered, path), () => "") !== uri,
        ),
        byKey,
      );
      scopes.push(
        Array.reduce(decls, rendered, (accumulated, [path, uri]) =>
          HashMap.set(accumulated, path, uri),
        ),
      );
      const xmlns = decls
        .map(([path, uri]) =>
          path === ""
            ? ` xmlns="${escapeAttribute(uri)}"`
            : ` xmlns:${path}="${escapeAttribute(uri)}"`,
        )
        .join("");
      const attrs = Array.sort(attributes, byNamespaceThenLocal)
        .map((attribute) => ` ${attribute.name.qualified}="${escapeAttribute(attribute.value)}"`)
        .join("");
      return `<${xmlElement.name.qualified}${xmlns}${attrs}>`;
    },
  });

/**
 * Exclusive XML Canonicalization 1.0 of nodes, an element or a document: namespace declarations only where visibly used, attributes in canonical order, comments dropped unless `comments` is set.
 *
 * @since 0.1.0
 * @category canonicalization
 */
export const exclusive = (
  input: XmlNode | XmlDocument | ReadonlyArray<XmlNode>,
  options?: C14nOptions,
): string => {
  const comments = options?.comments ?? false;
  const isDoc = isXmlDocument(input);
  const nodes: ReadonlyArray<XmlNode> = isDoc ? input.children : Array.ensure(input);
  const parts = nodes.map((node) => {
    // The namespace bindings rendered by each open element and its ancestors.
    const scopes: Array<Bindings> = [HashMap.empty()];
    return Iterable.reduce(
      preorder([node], (xmlNode) => (isElement(xmlNode) ? xmlNode.children : undefined)),
      "",
      (out, step) => {
        if (isEnter(step)) return out + render(step.node, scopes, comments);
        scopes.pop();
        return isElement(step.node) ? out + `</${step.node.name.qualified}>` : out;
      },
    );
  });
  // Canonical XML separates a document's top-level nodes with line feeds.
  return isDoc ? parts.filter((part) => part !== "").join("\n") : parts.join("");
};
