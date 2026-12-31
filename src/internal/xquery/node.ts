/**
 * XDM nodes as handles over the immutable XML DOM.
 *
 * DOM nodes are values: they have no parents and no identity (two equal
 * subtrees are interchangeable, and one value may even appear twice in a
 * tree). XDM nodes have both. An {@link XdmNode} is a handle on one place in a
 * tree: it knows its parent and its position, so it has a document order, and
 * it is the only handle on that place, so node identity is object identity.
 * A tree's handles are made lazily, as a query reaches them, and every walk
 * over them goes through the stack-safe `preorder` (or a loop up the parent
 * chain), so a document of any depth is fine.
 *
 * The DOM's text and CDATA nodes become XDM text nodes, adjacent ones merged
 * and empty ones dropped, as the XDM requires; namespace declarations are not
 * attributes but the element's in-scope namespaces.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Iterable from "effect/Iterable";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import { isEnter, preorder } from "../tree.ts";
import { Namespaces, QName } from "../../Name.ts";
import { Cursor } from "../../Xml/Cursor.ts";
import type {
  XmlAttribute,
  XmlComment,
  XmlDocument,
  XmlElement,
  XmlNode,
  XmlProcessingInstruction,
} from "../../Xml/Node.ts";
import * as Nodes from "../nodes.ts";
import { maybe } from "../optional.ts";
import { prefixOf, uriOf } from "../qnames.ts";

/**
 * The seven kinds of XDM node.
 *
 * @since 0.1.0
 * @category models
 */
export type NodeKind =
  | "document"
  | "element"
  | "attribute"
  | "text"
  | "comment"
  | "processing-instruction"
  | "namespace";

/**
 * A namespace binding: what a namespace node stands for.
 *
 * @since 0.1.0
 * @category models
 */
export interface NamespaceBinding {
  /** The prefix, `""` for the default namespace. */
  readonly prefix: string;
  /** The namespace URI. */
  readonly uri: string;
}

/** What one tree's handles share. */
interface Tree {
  /** Orders trees against each other: trees made earlier come first. */
  readonly order: number;
  readonly documentUri: Option.Option<string>;
  readonly baseUri: Option.Option<string>;
}

/**
 * Options for {@link XdmNode.fromDocument} and {@link XdmNode.fromElement}.
 *
 * @since 0.1.0
 * @category options
 */
export interface NodeOptions {
  /** The document URI (`fn:document-uri`); also the base URI unless `baseUri` is given. */
  readonly documentUri?: string;
  /** The base URI that `xml:base` attributes resolve against (`fn:base-uri`). */
  readonly baseUri?: string;
}

/** An element's name and attributes: an ancestor that {@link XdmNode.underAncestors} copies. */
interface Shallow {
  readonly name: QName;
  readonly attributes: ReadonlyArray<XmlAttribute>;
}

const noAncestry: ReadonlyArray<Shallow> = [];

/** Which of its parent's lists a node is in; also their order in document order. */
const NAMESPACES = 0;
const ATTRIBUTES = 1;
const CHILDREN = 2;

/** The DOM content behind a handle, tagged by node kind. */
type Content =
  | { readonly _tag: "document"; readonly node: XmlDocument }
  | { readonly _tag: "element"; readonly node: XmlElement; readonly dom: number }
  | { readonly _tag: "attribute"; readonly node: XmlAttribute }
  /** `dom` and `end` delimit the run of DOM text and CDATA nodes merged into it (both -1 for a parentless one). */
  | { readonly _tag: "text"; readonly data: string; readonly dom: number; readonly end: number }
  | { readonly _tag: "comment"; readonly node: XmlComment; readonly dom: number }
  | {
      readonly _tag: "processing-instruction";
      readonly node: XmlProcessingInstruction;
      readonly dom: number;
    }
  | { readonly _tag: "namespace"; readonly binding: NamespaceBinding };

/**
 * How many trees have been made: each new tree's place in the order between
 * trees, and the start of its nodes' `generate-id`. A module-level counter is
 * safe: it is only read and bumped together, synchronously, so concurrent
 * evaluations (fibers interleave only between synchronous steps) each get
 * distinct, increasing numbers, as XDM's stable order between trees needs.
 * A worker has its own module and its own nodes, which can't reach another's.
 */
let trees = 0;

const isElement = (node: XmlNode): node is XmlElement => Predicate.isTagged(node, "XmlElement");

const isTextLike = (node: XmlNode): node is Extract<XmlNode, { readonly data: string }> =>
  Predicate.isTagged(node, "XmlText") || Predicate.isTagged(node, "XmlCData");

/** Whether an attribute is a namespace declaration (`xmlns`, `xmlns:p`), which XDM does not count as one. */
const isNamespaceDeclaration = (xmlAttribute: XmlAttribute): boolean =>
  prefixOf(xmlAttribute.name) === "xmlns" ||
  (prefixOf(xmlAttribute.name) === null && xmlAttribute.name.local === "xmlns");

/** Append the data of the DOM text or CDATA node at `dom`, merging it into a text node just before it. */
const appendText = (out: Array<Content>, data: string, dom: number): Array<Content> => {
  if (data === "") return out;
  const last = out.at(-1);
  if (last !== undefined && Predicate.isTagged(last, "text"))
    out[out.length - 1] = { _tag: "text", data: last.data + data, dom: last.dom, end: dom + 1 };
  else out.push({ _tag: "text", data, dom, end: dom + 1 });
  return out;
};

/** Append one content (the accumulator is local to {@link childContents}). */
const push = (out: Array<Content>, content: Content): Array<Content> => {
  out.push(content);
  return out;
};

/**
 * The XDM children of a DOM node list: elements, comments and processing
 * instructions one for one, and each run of text and CDATA as one text node
 * (none when the run is empty).
 */
const childContents = (nodes: ReadonlyArray<XmlNode>): ReadonlyArray<Content> =>
  Array.reduce(nodes, Array.empty<Content>(), appendChild);

/**
 * Append the content of the DOM child at `dom`. Run once per child whenever
 * a node's children are first read: tag guards, not a `Match` table, which
 * would build its handlers for every child.
 */
const appendChild = (out: Array<Content>, node: XmlNode, dom: number): Array<Content> => {
  if (Predicate.isTagged(node, "XmlElement")) return push(out, { _tag: "element", node, dom });
  if (Predicate.isTagged(node, "XmlText") || Predicate.isTagged(node, "XmlCData"))
    return appendText(out, node.data, dom);
  if (Predicate.isTagged(node, "XmlComment")) return push(out, { _tag: "comment", node, dom });
  return Predicate.isTagged(node, "XmlProcessingInstruction")
    ? push(out, { _tag: "processing-instruction", node, dom })
    : out;
};

/** The concatenated text under DOM nodes, without recursion. */
const textUnder = (nodes: ReadonlyArray<XmlNode>): string =>
  Iterable.reduce(
    preorder(nodes, (node) => (isElement(node) ? node.children : undefined)),
    "",
    (out, step) => (isEnter(step) && isTextLike(step.node) ? out + step.node.data : out),
  );

/**
 * An XDM node: a handle on one place in a tree of DOM nodes, with identity, a parent and a document order.
 *
 * Make the root of a tree with {@link XdmNode.fromDocument} (a document node)
 * or {@link XdmNode.fromElement} (a parentless element), and reach the rest
 * through {@link XdmNode.children}, {@link XdmNode.attributes} and
 * {@link XdmNode.namespaces}. Each place in a tree has exactly one handle, so
 * two handles are the same node exactly when they are `===`.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect"
 * import { Xml, XQuery } from "@thomasfosterau/effect-xml"
 *
 * const doc = XQuery.XdmNode.fromDocument(Effect.runSync(Xml.parse(`<a x="1">one<![CDATA[two]]><b/></a>`)))
 * const [a] = doc.children
 * if (a !== undefined) {
 *   console.log(a.kind, a.children.length) // "element" 2 (the text and CDATA merge)
 *   console.log(a.stringValue) // "onetwo"
 *   const [x] = a.attributes
 *   const [, b] = a.children
 *   if (x !== undefined && b !== undefined) console.log(XQuery.compareDocumentOrder(x, b)) // -1
 * }
 * ```
 *
 * @since 0.1.0
 * @category models
 */
export class XdmNode {
  /** Tags the item kind. */
  readonly _tag = "XdmNode";
  /** The kind of node. */
  readonly kind: NodeKind;
  /** The position among the parent's children, attributes or namespaces (0 at the root). */
  readonly index: number;
  /** How many ancestors the node has. */
  readonly depth: number;
  private readonly tree: Tree;
  /**
   * The parent as made so far: `None` above a node whose ancestors are still
   * to be made (see {@link ancestry}). Read through {@link above}, but where
   * both nodes are known to be in one tree.
   */
  private up: Option.Option<XdmNode>;
  /** Ancestors not made yet (outermost first): see {@link XdmNode.underAncestors}. */
  private ancestry: ReadonlyArray<Shallow> = noAncestry;
  private readonly list: number;
  private readonly content: Content;
  private childCache: Option.Option<ReadonlyArray<XdmNode>> = Option.none();
  private attributeCache: Option.Option<ReadonlyArray<XdmNode>> = Option.none();
  private namespaceCache: Option.Option<ReadonlyArray<XdmNode>> = Option.none();
  private cursorCache: Option.Option<Cursor> = Option.none();

  private constructor(
    tree: Tree,
    parent: Option.Option<XdmNode>,
    list: number,
    index: number,
    content: Content,
    depth = Option.isSome(parent) ? parent.value.depth + 1 : 0,
  ) {
    this.kind = content._tag;
    this.tree = tree;
    this.up = parent;
    this.list = list;
    this.index = index;
    this.depth = depth;
    this.content = content;
  }

  /** The parent, made first if it was left until needed. */
  private get above(): Option.Option<XdmNode> {
    if (Array.isReadonlyArrayNonEmpty(this.ancestry)) this.attach(this.ancestry);
    return this.up;
  }

  /** Make the copies of the ancestors, each holding the next as its only child, and the nodes over them. */
  private attach(ancestry: Array.NonEmptyReadonlyArray<Shallow>): void {
    this.ancestry = noAncestry;
    const content = this.content;
    if (!Predicate.isTagged(content, "element")) return;
    const copies = Array.scanRight(ancestry, content.node, (inner, shallow) =>
      Nodes.element(shallow.name, shallow.attributes, [inner]),
    );
    const tree = this.tree;
    const top = new XdmNode(tree, Option.none(), CHILDREN, 0, {
      _tag: "element",
      node: copies[0],
      dom: 0,
    });
    const parent = Array.reduce(copies.slice(1, -1), top, (above, node) => {
      const below = new XdmNode(tree, Option.some(above), CHILDREN, 0, {
        _tag: "element",
        node,
        dom: 0,
      });
      above.childCache = Option.some([below]);
      return below;
    });
    parent.childCache = Option.some([this]);
    this.up = Option.some(parent);
  }

  private static tree(options: NodeOptions | undefined): Tree {
    trees += 1;
    const documentUri = Option.fromUndefinedOr(options?.documentUri);
    return {
      order: trees,
      documentUri,
      baseUri: Option.orElse(Option.fromUndefinedOr(options?.baseUri), () => documentUri),
    };
  }

  /** A document node over a parsed document: the root of a new tree. */
  static fromDocument(document: XmlDocument, options?: NodeOptions): XdmNode {
    return new XdmNode(XdmNode.tree(options), Option.none(), CHILDREN, 0, {
      _tag: "document",
      node: document,
    });
  }

  /** A parentless element node over a DOM element: the root of a new tree. */
  static fromElement(element: XmlElement, options?: NodeOptions): XdmNode {
    return new XdmNode(XdmNode.tree(options), Option.none(), CHILDREN, 0, {
      _tag: "element",
      node: element,
      dom: 0,
    });
  }

  /**
   * @internal An element node under copies of `ancestors` (outermost first),
   * which keep their names and attributes and hold only the next of them as a
   * child, in a new tree: what `XQuery.stream` makes of a match. The copies
   * are made the first time anything reads above the element.
   */
  static underAncestors(
    node: XmlElement,
    ancestors: ReadonlyArray<Shallow>,
    options?: NodeOptions,
  ): XdmNode {
    const made = new XdmNode(
      XdmNode.tree(options),
      Option.none(),
      CHILDREN,
      0,
      { _tag: "element", node, dom: 0 },
      ancestors.length,
    );
    made.ancestry = ancestors;
    return made;
  }

  /**
   * A parentless attribute node: the root of a new tree, as a computed
   * attribute constructor makes one.
   */
  static fromAttribute(attribute: XmlAttribute, options?: NodeOptions): XdmNode {
    return XdmNode.parentless({ _tag: "attribute", node: attribute }, options);
  }

  /** A parentless text node: the root of a new tree, as a text constructor makes one. */
  static fromText(data: string, options?: NodeOptions): XdmNode {
    return XdmNode.parentless({ _tag: "text", data, dom: -1, end: -1 }, options);
  }

  /** A parentless comment node: the root of a new tree, as a comment constructor makes one. */
  static fromComment(comment: XmlComment, options?: NodeOptions): XdmNode {
    return XdmNode.parentless({ _tag: "comment", node: comment, dom: -1 }, options);
  }

  /**
   * A parentless processing-instruction node: the root of a new tree, as a
   * processing-instruction constructor makes one.
   */
  static fromProcessingInstruction(
    instruction: XmlProcessingInstruction,
    options?: NodeOptions,
  ): XdmNode {
    return XdmNode.parentless(
      { _tag: "processing-instruction", node: instruction, dom: -1 },
      options,
    );
  }

  /** A parentless namespace node: the root of a new tree, as a namespace constructor makes one. */
  static fromNamespace(binding: NamespaceBinding, options?: NodeOptions): XdmNode {
    return XdmNode.parentless({ _tag: "namespace", binding }, options);
  }

  private static parentless(content: Content, options: NodeOptions | undefined): XdmNode {
    return new XdmNode(XdmNode.tree(options), Option.none(), CHILDREN, 0, content);
  }

  /** Where `left` is in document order relative to `right` (see {@link compareDocumentOrder}). */
  static compare(left: XdmNode, right: XdmNode): -1 | 0 | 1 {
    if (left === right) return 0;
    if (left.tree !== right.tree) return left.tree.order < right.tree.order ? -1 : 1;
    const firstXdmNode = XdmNode.ancestorAt(left, right.depth);
    const secondXdmNode = XdmNode.ancestorAt(right, left.depth);
    // One is an ancestor of the other: ancestors come first.
    if (firstXdmNode === secondXdmNode) return left.depth < right.depth ? -1 : 1;
    const [thirdXdmNode, fourthXdmNode] = XdmNode.belowCommonAncestor(firstXdmNode, secondXdmNode);
    if (thirdXdmNode.list !== fourthXdmNode.list)
      return thirdXdmNode.list < fourthXdmNode.list ? -1 : 1;
    return thirdXdmNode.index < fourthXdmNode.index ? -1 : 1;
  }

  /**
   * `node`, or its ancestor at `depth` when it is deeper. A loop, so the depth
   * of a tree is never the depth of the stack.
   */
  // The two climbs below read `up` as made so far. They stop at a depth both
  // nodes reach, or below their common ancestor; a node over which the
  // ancestors are still to be made is the shallowest of its tree until they
  // are, so neither climbs past it before then.
  private static ancestorAt(node: XdmNode, depth: number): XdmNode {
    let at = node;
    while (at.depth > depth && Option.isSome(at.up)) at = at.up.value;
    return at;
  }

  /** Two distinct nodes at the same depth of a tree, climbed to the children of their nearest common ancestor. */
  private static belowCommonAncestor(left: XdmNode, right: XdmNode): readonly [XdmNode, XdmNode] {
    let firstXdmNode = left;
    let secondXdmNode = right;
    while (
      Option.isSome(firstXdmNode.up) &&
      Option.isSome(secondXdmNode.up) &&
      firstXdmNode.up.value !== secondXdmNode.up.value
    ) {
      firstXdmNode = firstXdmNode.up.value;
      secondXdmNode = secondXdmNode.up.value;
    }
    return [firstXdmNode, secondXdmNode];
  }

  /** The root of the tree `node` is in. */
  private static rootOf(node: XdmNode): XdmNode {
    let at = node;
    while (Option.isSome(at.above)) at = at.above.value;
    return at;
  }

  /**
   * A string that identifies the node among every node of every tree, as
   * `fn:generate-id` needs: the tree, then the node's position under each
   * ancestor. It starts with a letter and is otherwise letters and digits.
   */
  get identity(): string {
    // Each step is a letter for the list the node is in (namespaces,
    // attributes, children) and its index there, from the root down.
    let steps = "";
    let at: Option.Option<XdmNode> = Option.some(this);
    while (Option.isSome(at) && Option.isSome(at.value.above)) {
      steps = `${"nac"[at.value.list] ?? ""}${at.value.index}${steps}`;
      at = at.value.above;
    }
    return `t${this.tree.order}${steps}`;
  }

  /** The parent: an element or document node; `None` at the root of a tree. */
  get parent(): Option.Option<XdmNode> {
    return this.above;
  }

  /** The children: elements, text, comments and processing instructions (none but for documents and elements). */
  get children(): ReadonlyArray<XdmNode> {
    if (Option.isSome(this.childCache)) return this.childCache.value;
    const current = this.content;
    const contents =
      Predicate.isTagged(current, "document") || Predicate.isTagged(current, "element")
        ? childContents(current.node.children)
        : [];
    const children = contents.map(
      (content, index) => new XdmNode(this.tree, Option.some(this), CHILDREN, index, content),
    );
    this.childCache = Option.some(children);
    return children;
  }

  /** The attributes, not counting namespace declarations (none but for elements). */
  get attributes(): ReadonlyArray<XdmNode> {
    if (Option.isSome(this.attributeCache)) return this.attributeCache.value;
    const content = this.content;
    const declared = Predicate.isTagged(content, "element")
      ? content.node.attributes.filter((attribute) => !isNamespaceDeclaration(attribute))
      : [];
    const attributes = declared.map(
      (node, index) =>
        new XdmNode(this.tree, Option.some(this), ATTRIBUTES, index, { _tag: "attribute", node }),
    );
    this.attributeCache = Option.some(attributes);
    return attributes;
  }

  /** The in-scope namespaces, as namespace nodes, the `xml` prefix first (none but for elements). */
  get namespaces(): ReadonlyArray<XdmNode> {
    if (Option.isSome(this.namespaceCache)) return this.namespaceCache.value;
    const namespaces = inScopeNamespaces(this).map(
      (binding, index) =>
        new XdmNode(this.tree, Option.some(this), NAMESPACES, index, {
          _tag: "namespace",
          binding,
        }),
    );
    this.namespaceCache = Option.some(namespaces);
    return namespaces;
  }

  /**
   * The node's name (`dm:node-name`): an element's or attribute's QName, a
   * processing instruction's target, a namespace node's prefix (`None` for
   * the default namespace); `None` for the other kinds.
   */
  get name(): Option.Option<QName> {
    // Read on every name test of a path step: tag guards, not a `Match`
    // table, which made name tests a fifth of an XPath query's time.
    const content = this.content;
    if (Predicate.isTagged(content, "element") || Predicate.isTagged(content, "attribute"))
      return Option.some(content.node.name);
    if (Predicate.isTagged(content, "processing-instruction"))
      return Option.some(QName.simple(content.node.target));
    if (Predicate.isTagged(content, "namespace") && content.binding.prefix !== "")
      return Option.some(QName.simple(content.binding.prefix));
    return Option.none();
  }

  /**
   * The string value (`dm:string-value`): the text under a document or
   * element, an attribute's value, a text node's or comment's content, a
   * processing instruction's data or a namespace node's URI.
   */
  get stringValue(): string {
    // Read whenever a node is atomized: tag guards, as for `name`.
    const content = this.content;
    if (Predicate.isTagged(content, "element")) return content.node.textContent;
    if (Predicate.isTagged(content, "attribute")) return content.node.value;
    if (Predicate.isTagged(content, "text")) return content.data;
    if (Predicate.isTagged(content, "namespace")) return content.binding.uri;
    if (Predicate.isTagged(content, "document")) return textUnder(content.node.children);
    return content.node.data;
  }

  /**
   * The DOM node this one stands for: the document, element, attribute,
   * comment or processing instruction; a text node's content; a namespace
   * node's binding.
   */
  get dom():
    | XmlDocument
    | XmlElement
    | XmlAttribute
    | XmlComment
    | XmlProcessingInstruction
    | string
    | NamespaceBinding {
    const content = this.content;
    if (Predicate.isTagged(content, "text")) return content.data;
    if (Predicate.isTagged(content, "namespace")) return content.binding;
    return content.node;
  }

  /**
   * @internal Where the node's DOM content starts among its parent's DOM
   * `children`: an element's, comment's or processing instruction's index, or
   * the first of the text and CDATA nodes a text node merges; -1 for a node
   * that isn't a DOM child (a document, attribute or namespace node, or a
   * parentless node).
   */
  get domStart(): number {
    const content = this.content;
    return Predicate.hasProperty(content, "dom") && Option.isSome(this.above) ? content.dom : -1;
  }

  /** @internal Where the node's DOM content ends among its parent's DOM `children` (exclusive); -1 as for {@link domStart}. */
  get domEnd(): number {
    const content = this.content;
    if (Option.isNone(this.above)) return -1;
    if (Predicate.isTagged(content, "text")) return content.end;
    return Predicate.hasProperty(content, "dom") ? content.dom + 1 : -1;
  }

  /** The element this node stands for, if it is an element node. */
  get element(): Option.Option<XmlElement> {
    const content = this.content;
    return Predicate.isTagged(content, "element") ? Option.some(content.node) : Option.none();
  }

  /** The root of the tree: a document node, or a parentless element. */
  get root(): XdmNode {
    return XdmNode.rootOf(this);
  }

  /** The document URI (`fn:document-uri`), for a document node that has one. */
  get documentUri(): Option.Option<string> {
    return this.kind === "document" ? this.tree.documentUri : Option.none();
  }

  /**
   * The base URI (`fn:base-uri`): the tree's base URI with every `xml:base` on
   * the way down resolved against it. An attribute, text node, comment or
   * processing instruction has its parent's; a namespace node has none.
   */
  get baseUri(): Option.Option<string> {
    if (this.kind === "namespace") return Option.none();
    return Option.match(this.cursor, {
      onSome: (cursor) => cursor.base,
      onNone: () =>
        Option.match(this.above, {
          onNone: () => (this.kind === "document" ? this.tree.baseUri : Option.none()),
          onSome: (parent) => parent.baseUri,
        }),
    });
  }

  /** The language (`xml:lang`) in scope, as `fn:lang` tests it: an element's own or its nearest ancestor's. */
  get lang(): Option.Option<string> {
    return Option.match(this.cursor, {
      onSome: (cursor) => cursor.lang,
      onNone: () => Option.flatMap(this.above, (parent) => parent.lang),
    });
  }

  /** An element's cursor, which resolves what it inherits (`xml:base`, `xml:lang`). */
  private get cursor(): Option.Option<Cursor> {
    const content = this.content;
    if (!Predicate.isTagged(content, "element")) return Option.none();
    if (Option.isNone(this.cursorCache)) {
      const parentCursor = Option.flatMap(this.above, (parent) => parent.cursor);
      this.cursorCache = Option.some(
        Option.match(parentCursor, {
          onNone: () =>
            Cursor.root(content.node, maybe("base", Option.getOrUndefined(this.tree.baseUri))),
          onSome: (cursor) => cursor.at(content.node, content.dom),
        }),
      );
    }
    return this.cursorCache;
  }
}

/** The bindings an element itself makes or uses: declarations, then its name's and its attributes' namespaces. */
const ownBindings = (element: XmlElement): ReadonlyArray<readonly [string, string]> => [
  ...element.attributes.flatMap((attribute): ReadonlyArray<readonly [string, string]> =>
    isNamespaceDeclaration(attribute)
      ? [[prefixOf(attribute.name) === null ? "" : attribute.name.local, attribute.value]]
      : [],
  ),
  ...[element.name, ...element.attributes.map((attribute) => attribute.name)].flatMap(
    (name): ReadonlyArray<readonly [string, string]> => {
      const uri = uriOf(name);
      const prefix = prefixOf(name);
      return uri === null || prefix === "xmlns" || prefix === "xml" ? [] : [[prefix ?? "", uri]];
    },
  ),
];

/** An element node and its ancestor elements, nearest first. */
const elementChain = (node: XdmNode): ReadonlyArray<XmlElement> => {
  const chain: Array<XmlElement> = [];
  for (let at = Option.some(node); Option.isSome(at); at = at.value.parent)
    Option.map(at.value.element, (element) => chain.push(element));
  return chain;
};

const byPrefix = /*#__PURE__*/ Order.mapInput(
  Order.String,
  ([prefix]: readonly [string, string]) => prefix,
);

/**
 * An element's in-scope namespaces: each prefix bound by the element or its
 * nearest ancestor that binds it (`xmlns=""` unbinds the default), plus `xml`.
 */
const inScopeNamespaces = (node: XdmNode): ReadonlyArray<NamespaceBinding> => {
  if (node.kind !== "element") return [];
  const bindings = Array.reduce(
    elementChain(node),
    HashMap.empty<string, string>(),
    (found, element) =>
      Array.reduce(ownBindings(element), found, (acc, [prefix, uri]) =>
        HashMap.has(acc, prefix) ? acc : HashMap.set(acc, prefix, uri),
      ),
  );
  return [
    { prefix: "xml", uri: Namespaces.xml },
    ...Array.flatMap(
      Array.sort(Array.fromIterable(bindings), byPrefix),
      ([prefix, uri]): ReadonlyArray<NamespaceBinding> =>
        prefix === "xml" || uri === "" ? [] : [{ prefix, uri }],
    ),
  ];
};

/**
 * Where `a` is in document order relative to `b`: -1 before, 0 the same node, 1 after.
 *
 * Within a tree, a node comes before its descendants, an element's namespace
 * nodes and attributes come before its children, and siblings come in order.
 * Nodes in different trees are ordered by when their trees were made, which
 * is stable but otherwise arbitrary, as XDM allows.
 *
 * @since 0.1.0
 * @category ordering
 */
export const compareDocumentOrder = (left: XdmNode, right: XdmNode): -1 | 0 | 1 =>
  XdmNode.compare(left, right);

/**
 * Nodes in document order with duplicates removed, as a path expression's result is.
 *
 * @since 0.1.0
 * @category ordering
 */
export const sortDocumentOrder = (nodes: ReadonlyArray<XdmNode>): ReadonlyArray<XdmNode> =>
  Array.dedupeAdjacentWith(
    Array.sort(nodes, compareDocumentOrder),
    (left, right) => left === right,
  );
