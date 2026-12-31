/**
 * XQuery's node constructors (XQuery 3.1 §3.9): direct and computed element,
 * attribute, text, document, comment, processing-instruction and namespace
 * constructors.
 *
 * A constructor builds an immutable DOM value with `internal/nodes.ts` and
 * hands it out as the root of a new XDM tree, so every node it makes has a
 * fresh identity and nodes in its content are copies. In-scope namespaces
 * are carried by the DOM as XML carries them: namespace declaration
 * attributes on an element, and the bindings its own name and attributes
 * use. Each constructed element declares every binding it makes
 * (namespace fixup), and copying an element into a new parent adds what the
 * copy-namespaces mode asks of it: `xmlns=""` where an unprefixed name in no
 * namespace would otherwise inherit a default namespace, and, under
 * `no-inherit`, an undeclaration (`xmlns:p=""`) for each binding of the new
 * parent the copy does not have itself.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Iterable from "effect/Iterable";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { isValidNCName, QName } from "../../../Name.ts";
import type { XmlAttribute, XmlElement, XmlNode } from "../../../Xml/Node.ts";
import * as Nodes from "../../nodes.ts";
import { prefixOf, uriOf } from "../../qnames.ts";
import { isEnter, preorder } from "../../tree.ts";
import { atomicString, type AtomicValue } from "../atomic.ts";
import { ArrayItem, atomize, isAtomic, isNode, type Sequence } from "../item.ts";
import { XdmNode, type NamespaceBinding, type NodeOptions } from "../node.ts";
import { elementScope } from "../parser/analyze.ts";
import type { DirNamespace, EQName, Expr as ExprT } from "../parser/ast.ts";
import { ComputedName, ComputedNCName, Expr } from "../parser/ast.ts";
import { Namespaces } from "../parser/builtins.ts";
import { AtomicTypes, derivesFrom } from "../types.ts";
import { raise, unwrap } from "./raise.ts";
import type { Code, Ctx } from "./runtime.ts";
import { resolve, type Scope } from "./scope.ts";
import { maybe } from "../../optional.ts";

/** The evaluator's expression compiler, passed in to avoid an import cycle. */
type CompileExpr = (e: ExprT, scope: Scope) => Code;

type DirElementT = Extract<ExprT, { readonly _tag: "DirElement" }>;

/** A prefix and the URI it is bound to (`""` for the default namespace, or an undeclaration). */
type Bindings = Array<readonly [prefix: string, uri: string]>;

/** The static context's construction settings, read once per constructor. */
interface Modes {
  /** `declare boundary-space strip` (the default): boundary whitespace is dropped. */
  readonly strip: boolean;
  /** `copy-namespaces preserve` (the default): a copied element keeps all its in-scope namespaces. */
  readonly preserve: boolean;
  /** `copy-namespaces inherit` (the default): a copied element inherits its new parent's. */
  readonly inherit: boolean;
  /** The trees constructors make: their base URI is the static base URI. */
  readonly options: NodeOptions;
}

const modesOf = (scope: Scope): Modes => {
  const context = scope.statics.context;
  return {
    strip: context.boundarySpace === "strip",
    preserve: context.copyNamespaces.preserve,
    inherit: context.copyNamespaces.inherit,
    options: maybe("baseUri", Option.getOrUndefined(context.baseUri)),
  };
};

// -----------------------------------------------------------------------------
// Namespace declarations in the DOM
// -----------------------------------------------------------------------------

const isElement = (node: XmlNode): node is XmlElement => Predicate.isTagged(node, "XmlElement");

const isDeclaration = (xmlAttribute: XmlAttribute): boolean =>
  prefixOf(xmlAttribute.name) === "xmlns" ||
  (prefixOf(xmlAttribute.name) === null && xmlAttribute.name.local === "xmlns");

/** A namespace declaration attribute, named as the XML tree builder names one. */
const declaration = (prefix: string, uri: string): XmlAttribute =>
  Nodes.attribute(
    prefix === ""
      ? Nodes.qname(null, "xmlns", null)
      : Nodes.qname("xmlns", prefix, Namespaces.xmlns),
    uri,
  );

const lookup = (bindings: Bindings, prefix: string): string | undefined =>
  bindings.find(([path]) => path === prefix)?.[1];

/**
 * The bindings an element makes itself: its declarations (undeclarations
 * included), then those its name and attributes use.
 */
const ownScope = (element: XmlElement): Bindings => {
  const out: Bindings = [];
  const add = (prefix: string, uri: string) => {
    if (lookup(out, prefix) === undefined) out.push([prefix, uri]);
  };
  element.attributes.forEach((attribute) => {
    if (isDeclaration(attribute))
      add(prefixOf(attribute.name) === null ? "" : attribute.name.local, attribute.value);
  });
  [element.name, ...element.attributes.map((attribute) => attribute.name)].forEach((qName) => {
    const uri = uriOf(qName);
    const prefix = prefixOf(qName);
    if (uri !== null && prefix !== "xml" && prefix !== "xmlns") add(prefix ?? "", uri);
  });
  return out;
};

const withAttributes = (element: XmlElement, attributes: ReadonlyArray<XmlAttribute>) =>
  Nodes.element(element.name, attributes, element.children);

/**
 * A copy of an element for `copy-namespaces no-preserve`: no namespace
 * declarations anywhere in it, so each element keeps only the bindings its
 * name and attributes use, and `xmlns=""` where an unprefixed name in no
 * namespace would inherit a default namespace. Stack-safe.
 */
const stripNamespaces = (root: XmlElement): XmlElement => {
  interface Frame {
    readonly source: XmlElement;
    readonly children: Array<XmlNode>;
    readonly defaultNamespace: string;
    readonly undeclare: boolean;
  }
  const frames: Array<Frame> = [];
  const steps = preorder<XmlNode>([root], (xmlNode) =>
    isElement(xmlNode) ? xmlNode.children : undefined,
  );
  return Iterable.reduce(steps, root, (result, step) => {
    const node = step.node;
    const parent = frames.at(-1);
    if (!isElement(node)) {
      parent?.children.push(node);
      return result;
    }
    if (isEnter(step)) {
      const inherited = parent?.defaultNamespace ?? "";
      const unprefixed = prefixOf(node.name) === null;
      frames.push({
        source: node,
        children: [],
        defaultNamespace: unprefixed ? (uriOf(node.name) ?? "") : inherited,
        undeclare: unprefixed && uriOf(node.name) === null && inherited !== "",
      });
      return result;
    }
    const frame = frames.pop();
    if (frame === undefined) return result;
    const kept = frame.source.attributes.filter((attribute) => !isDeclaration(attribute));
    const built = Nodes.element(
      frame.source.name,
      frame.undeclare ? [declaration("", ""), ...kept] : kept,
      frame.children,
    );
    const outer = frames.at(-1);
    if (outer === undefined) return built;
    outer.children.push(built);
    return result;
  });
};

/** What a namespace node stands for. */
const bindingOf = (node: XdmNode): NamespaceBinding | undefined => {
  const dom = node.dom;
  return !Predicate.isString(dom) && "uri" in dom ? dom : undefined;
};

/** The DOM of an element node, copied as the copy-namespaces mode says (before its new parent is known). */
const copyElement = (node: XdmNode, element: XmlElement, modes: Modes): XmlElement => {
  if (!modes.preserve) return stripNamespaces(element);
  // A root's in-scope namespaces are its own.
  if (Option.isNone(node.parent)) return element;
  const inScope = node.namespaces.flatMap((namespace): ReadonlyArray<XmlAttribute> => {
    const namespaceBinding = bindingOf(namespace);
    return namespaceBinding === undefined || namespaceBinding.prefix === "xml"
      ? []
      : [declaration(namespaceBinding.prefix, namespaceBinding.uri)];
  });
  return withAttributes(element, [
    ...inScope,
    ...element.attributes.filter((attribute) => !isDeclaration(attribute)),
  ]);
};

/**
 * A copied element placed under a parent with bindings `parent`: what it must
 * declare to keep its own in-scope namespaces. `explicit` is given for a
 * direct constructor written in the parent's content: the namespaces declared
 * by the constructors enclosing it.
 */
const fixup = (
  element: XmlElement,
  parent: Bindings,
  inherit: boolean,
  explicit: Bindings | undefined,
): XmlElement => {
  const own = ownScope(element);
  const extra = explicit
    ? // A direct constructor written in the content: only what the enclosing constructors declare is inherited.
      parent.flatMap(([prefix, uri]) =>
        uri !== "" && lookup(own, prefix) === undefined && lookup(explicit, prefix) !== uri
          ? [declaration(prefix, "")]
          : [],
      )
    : inherit
      ? prefixOf(element.name) === null &&
        uriOf(element.name) === null &&
        lookup(own, "") === undefined &&
        (lookup(parent, "") ?? "") !== ""
        ? [declaration("", "")]
        : []
      : parent.flatMap(([prefix, uri]) =>
          uri !== "" && lookup(own, prefix) === undefined ? [declaration(prefix, "")] : [],
        );
  return Array.isArrayNonEmpty(extra)
    ? withAttributes(element, [...extra, ...element.attributes])
    : element;
};

// -----------------------------------------------------------------------------
// Content
// -----------------------------------------------------------------------------

/** Arrays in content stand for their members, flattened. */
const flattenArrays = (items: Sequence): Sequence =>
  items.some((item) => item instanceof ArrayItem)
    ? items.flatMap((item) =>
        item instanceof ArrayItem ? flattenArrays(item.members.flat()) : [item],
      )
    : items;

/**
 * A part of a constructor's content: literal text, an expression's code, or
 * a direct element constructor written as content, whose namespaces are
 * those of its enclosing declarations and its own names, never those the
 * parent only has for its names (XQuery 3.1 §3.9.1.4).
 */
type Part = string | Code | DirectContent;

/** A direct element constructor written in the content of another. */
class DirectContent {
  readonly code: Code;
  constructor(code: Code) {
    this.code = code;
  }
}

/**
 * The content of an element or document constructor as it is gathered
 * (XQuery 3.1 §3.9.1.3): attributes and namespace nodes first, then
 * children, with atomic values joined into text, adjacent text merged and
 * empty text dropped. Nodes are copied.
 */
class Content {
  readonly attributes: Array<XmlAttribute> = [];
  readonly namespaces: Array<NamespaceBinding> = [];
  readonly children: Array<XmlNode> = [];
  /** The positions among the children of the direct element constructors written in the content. */
  readonly direct: Array<number> = [];
  private hasChild = false;
  private readonly modes: Modes;
  /** A document's content: attributes and namespace nodes are type errors. */
  private readonly document: boolean;
  private readonly offset: number;

  constructor(modes: Modes, document: boolean, offset: number) {
    this.modes = modes;
    this.document = document;
    this.offset = offset;
  }

  text(data: string): void {
    if (data === "") return;
    const last = this.children.length - 1;
    const prev = this.children[last];
    if (prev !== undefined && Predicate.isTagged(prev, "XmlText"))
      this.children[last] = Nodes.text(prev.data + data);
    else this.children.push(Nodes.text(data));
    this.hasChild = true;
  }

  /** One enclosed expression's value: its adjacent atomic values make one text node, separated by spaces. */
  sequence(items: Sequence): void {
    flattenArrays(items).reduce((atomic, item) => {
      if (isAtomic(item)) {
        this.text(atomic ? ` ${atomicString(item)}` : atomicString(item));
        return true;
      }
      if (isNode(item)) this.node(item);
      else
        raise(
          "XQTY0105",
          "a function item can't be the content of an element or document",
          this.offset,
        );
      return false;
    }, false);
  }

  private leading(kind: string): void {
    if (this.document)
      raise("XPTY0004", `a document's content can't contain ${kind} node`, this.offset);
    if (this.hasChild)
      raise(
        "XQTY0024",
        `${kind} node can't follow other content of an element constructor`,
        this.offset,
      );
  }

  /** The value of a direct element constructor written as content. */
  nested(items: Sequence): void {
    items.forEach((item) => {
      if (isNode(item)) this.node(item, true);
    });
  }

  private node(node: XdmNode, direct = false): void {
    const dom = node.dom;
    const binding = bindingOf(node);
    if (!Predicate.isString(dom) && "value" in dom && "name" in dom) {
      this.leading("an attribute");
      this.attributes.push(dom);
    } else if (binding !== undefined) {
      this.leading("a namespace");
      this.namespaces.push(binding);
    } else if (node.kind === "document") node.children.forEach((child) => this.node(child));
    else if (node.kind === "text") this.text(node.stringValue);
    else {
      this.hasChild = true;
      if (Predicate.isTagged(dom, "XmlElement")) {
        if (direct) this.direct.push(this.children.length);
        this.children.push(copyElement(node, dom, this.modes));
      } else if (
        Predicate.isTagged(dom, "XmlComment") ||
        Predicate.isTagged(dom, "XmlProcessingInstruction")
      )
        this.children.push(dom);
    }
  }
}

/** Gather content from its parts, in a context. */
const gather = (
  parts: ReadonlyArray<Part>,
  ctx: Ctx,
  modes: Modes,
  document: boolean,
  offset: number,
): Content => {
  const content = new Content(modes, document, offset);
  parts.forEach((part) => {
    if (Predicate.isString(part)) content.text(part);
    else if (part instanceof DirectContent) content.nested(part.code(ctx));
    else content.sequence(part(ctx));
  });
  return content;
};

/** A prefix not bound in `bindings`, for an attribute whose namespace needs one. */
const freshPrefix = (bindings: Bindings): string =>
  // One of `ns0` … `nsN` is free, N being how many bindings there are.
  Array.makeBy(bindings.length + 1, (index) => `ns${index}`).find(
    (path) => lookup(bindings, path) === undefined,
  ) ?? "ns";

/** Bind `prefix`, or `err:XQDY0102` if it is bound to another URI already. */
const bind = (bindings: Bindings, prefix: string, uri: string, offset: number): void => {
  const known = lookup(bindings, prefix);
  if (known === undefined) bindings.push([prefix, uri]);
  else if (known !== uri)
    raise("XQDY0102", `the prefix "${prefix}" is bound to both "${known}" and "${uri}"`, offset);
};

/** An attribute's name with a prefix its element can bind to its namespace (namespace fixup). */
const attributeName = (name: QName, bindings: Bindings): QName => {
  const namespace = uriOf(name);
  const written = prefixOf(name);
  if (namespace === null || written === "xml") return name;
  if (written !== null) {
    const known = lookup(bindings, written);
    if (known === undefined) {
      bindings.push([written, namespace]);
      return name;
    }
    if (known === namespace) return name;
  }
  const existing = bindings.find(([path, uri]) => path !== "" && uri === namespace);
  const prefix = existing?.[0] ?? freshPrefix(bindings);
  if (existing === undefined) bindings.push([prefix, namespace]);
  return Nodes.qname(prefix, name.local, namespace);
};

/**
 * A constructed element: its name, the namespaces declared on it (a direct
 * constructor's declaration attributes) and its gathered content.
 */
const buildElement = (
  name: QName,
  declared: Bindings,
  attributes: ReadonlyArray<XmlAttribute>,
  content: Content,
  modes: Modes,
  offset: number,
  explicit: Bindings = declared,
): XdmNode => {
  const bindings: Bindings = [...declared];
  content.namespaces.forEach((namespaceBinding) =>
    bind(bindings, namespaceBinding.prefix, namespaceBinding.uri, offset),
  );
  const namespace = uriOf(name);
  if (namespace === null) {
    if (prefixOf(name) === null && (lookup(bindings, "") ?? "") !== "")
      raise(
        "XQDY0102",
        `the element ${name.local} is in no namespace but a default namespace is bound`,
        offset,
      );
  } else if (prefixOf(name) !== "xml") bind(bindings, prefixOf(name) ?? "", namespace, offset);
  const all = [...attributes, ...content.attributes];
  const keys = all.map(
    (xmlAttribute) => `{${uriOf(xmlAttribute.name) ?? ""}}${xmlAttribute.name.local}`,
  );
  const named = all.map((xmlAttribute, index) => {
    if (keys.indexOf(keys[index] ?? "") !== index)
      raise("XQDY0025", `the attribute ${xmlAttribute.name.qualified} is given twice`, offset);
    const qName = attributeName(xmlAttribute.name, bindings);
    return qName === xmlAttribute.name ? xmlAttribute : Nodes.attribute(qName, xmlAttribute.value);
  });
  const children = content.children.map((child, index) =>
    isElement(child)
      ? fixup(child, bindings, modes.inherit, content.direct.includes(index) ? explicit : undefined)
      : child,
  );
  const element = Nodes.element(
    name,
    [...bindings.map(([prefix, uri]) => declaration(prefix, uri)), ...named],
    children,
  );
  return XdmNode.fromElement(element, modes.options);
};

// -----------------------------------------------------------------------------
// Names
// -----------------------------------------------------------------------------

const qnameOf = (uri: string, local: string, prefix: Option.Option<string>): QName =>
  Nodes.qname(Option.getOrNull(prefix), local, uri === "" ? null : uri);

/** A computed constructor's name, from its expression's value (`err:XQDY0074` if it is not a QName). */
const dynamicName = (
  value: Sequence,
  scope: Scope,
  kind: "element" | "attribute",
  offset: number,
): QName => {
  const atoms = unwrap(atomize(value), offset);
  const [atomicValue] = atoms;
  if (atoms.length !== 1 || atomicValue === undefined)
    return raise("XPTY0004", `the name of a computed ${kind} must be one atomic value`, offset);
  if (isQName(atomicValue.value)) return atomicValue.value;
  if (
    atomicValue.type !== AtomicTypes.untypedAtomic &&
    !derivesFrom(atomicValue.type, AtomicTypes.string)
  )
    return raise(
      "XPTY0004",
      `the name of a computed ${kind} can't be an xs:${atomicValue.type.name}`,
      offset,
    );
  return lexicalName(atomicString(atomicValue).trim(), scope, kind, offset);
};

const isQName = /*#__PURE__*/ Schema.is(QName);

const invalidName = (text: string, offset: number): never =>
  raise("XQDY0074", `"${text}" is not a valid QName here`, offset);

/** A QName from a string: `local`, `prefix:local` or `Q{uri}local`, prefixes resolved statically. */
const lexicalName = (
  text: string,
  scope: Scope,
  kind: "element" | "attribute",
  offset: number,
): QName => {
  const braced = /^Q\{([^{}]*)\}(.*)$/.exec(text);
  if (braced !== null) {
    const [, uri = "", local = ""] = braced;
    return isValidNCName(local)
      ? qnameOf(uri.replace(/[ \t\r\n]+/g, " ").trim(), local, Option.none())
      : invalidName(text, offset);
  }
  const colon = text.indexOf(":");
  const prefix = colon < 0 ? undefined : text.slice(0, colon);
  const local = colon < 0 ? text : text.slice(colon + 1);
  if (!isValidNCName(local) || (prefix !== undefined && !isValidNCName(prefix)))
    return invalidName(text, offset);
  const name: EQName = {
    prefix: Option.fromUndefinedOr(prefix),
    local,
    uri: Option.none(),
    offset,
  };
  if (prefix !== undefined && lookupPrefix(scope, prefix) === undefined)
    return invalidName(text, offset);
  const expandedName = resolve(scope, name, kind);
  return qnameOf(expandedName.uri, expandedName.local, name.prefix);
};

const lookupPrefix = (scope: Scope, prefix: string): string | undefined =>
  prefix === "xml"
    ? Namespaces.xml
    : Option.getOrUndefined(HashMap.get(scope.statics.namespaces, prefix));

/** `err:XQDY0096` for an element name no element may have. */
const checkElementName = (name: QName, offset: number): QName => {
  const ns = uriOf(name);
  const bad =
    ns === Namespaces.xmlns ||
    prefixOf(name) === "xmlns" ||
    (prefixOf(name) === "xml" && ns !== Namespaces.xml) ||
    (ns === Namespaces.xml && prefixOf(name) !== "xml" && prefixOf(name) !== null) ||
    (ns === Namespaces.xml && prefixOf(name) === null);
  return bad ? raise("XQDY0096", `an element can't be named ${name.qualified}`, offset) : name;
};

/** `err:XQDY0044` for an attribute name no attribute may have. */
const checkAttributeName = (name: QName, offset: number): QName => {
  const ns = uriOf(name);
  const bad =
    ns === Namespaces.xmlns ||
    prefixOf(name) === "xmlns" ||
    (prefixOf(name) === null && ns === null && name.local === "xmlns") ||
    (prefixOf(name) === "xml" && ns !== Namespaces.xml) ||
    (ns === Namespaces.xml && prefixOf(name) !== "xml" && prefixOf(name) !== null);
  if (bad) return raise("XQDY0044", `an attribute can't be named ${name.qualified}`, offset);
  return ns === Namespaces.xml && prefixOf(name) === null
    ? Nodes.qname("xml", name.local, ns)
    : name;
};

/** A computed constructor's name: written, resolved now, or computed each time. */
const nameCode = (
  name: ComputedName,
  scope: Scope,
  kind: "element" | "attribute",
  compileExpr: CompileExpr,
  offset: number,
): ((ctx: Ctx) => QName) => {
  const check = kind === "element" ? checkElementName : checkAttributeName;
  return ComputedName.$match(name, {
    Static: ({ name: written }) => {
      const expandedName = resolve(scope, written, kind);
      const qName = qnameOf(expandedName.uri, expandedName.local, written.prefix);
      return () => check(qName, offset);
    },
    Dynamic: ({ expr }) => {
      const code = compileExpr(expr, scope);
      return (ctx: Ctx) => check(dynamicName(code(ctx), scope, kind, offset), offset);
    },
  });
};

/** A computed namespace or PI constructor's NCName: written, or computed (`""` allowed when `empty`). */
const ncnameCode = (
  name: ComputedNCName,
  scope: Scope,
  compileExpr: CompileExpr,
  what: "prefix" | "target",
  offset: number,
): ((ctx: Ctx) => string) =>
  ComputedNCName.$match(name, {
    Static:
      ({ name: text }) =>
      () =>
        text,
    Dynamic: ({ expr }) => {
      const code = compileExpr(expr, scope);
      return (ctx: Ctx) => {
        const atoms = unwrap(atomize(code(ctx)), offset);
        const [atomicValue] = atoms;
        if (Array.isReadonlyArrayEmpty(atoms) && what === "prefix") return "";
        if (atoms.length !== 1 || atomicValue === undefined)
          return raise("XPTY0004", `a computed ${what} must be one atomic value`, offset);
        if (
          atomicValue.type !== AtomicTypes.untypedAtomic &&
          !derivesFrom(atomicValue.type, AtomicTypes.string)
        )
          return raise(
            "XPTY0004",
            `a computed ${what} can't be an xs:${atomicValue.type.name}`,
            offset,
          );
        const trimText = atomicString(atomicValue).trim();
        if (trimText === "" && what === "prefix") return "";
        return isValidNCName(trimText)
          ? trimText
          : raise(
              what === "prefix" ? "XQDY0074" : "XQDY0041",
              `"${trimText}" is not a valid NCName`,
              offset,
            );
      };
    },
  });

// -----------------------------------------------------------------------------
// The constructors
// -----------------------------------------------------------------------------

/** An attribute with a value; `xml:id`'s value is whitespace-normalized, as `xml:id` processing does. */
const attributeNode = (name: QName, value: string): XmlAttribute =>
  Nodes.attribute(
    name,
    uriOf(name) === Namespaces.xml && name.local === "id"
      ? value.replace(/[ \t\r\n]+/g, " ").trim()
      : value,
  );

/** Atomized and joined by spaces, as attribute, text, comment and PI content is. */
const joined = (value: Sequence, offset: number): string =>
  unwrap(atomize(value), offset).map(atomicString).join(" ");

const joinedOrNone = (value: Sequence, offset: number): Option.Option<string> => {
  const atoms: ReadonlyArray<AtomicValue> = unwrap(atomize(value), offset);
  return Array.isReadonlyArrayEmpty(atoms)
    ? Option.none()
    : Option.some(atoms.map(atomicString).join(" "));
};

/** An attribute value written in a direct constructor: literal text and enclosed expressions. */
const attributeValue = (
  parts: ReadonlyArray<ExprT>,
  scope: Scope,
  compileExpr: CompileExpr,
  offset: number,
): ((ctx: Ctx) => string) => {
  const codes = parts.map((part): string | Code =>
    isDirText(part) ? part.value : compileExpr(part, scope),
  );
  if (codes.every(Predicate.isString)) {
    const text = codes.join("");
    return () => text;
  }
  return (ctx) =>
    codes.map((code) => (Predicate.isString(code) ? code : joined(code(ctx), offset))).join("");
};

const isDirText = Expr.$is("DirText");

const isDirElement = Expr.$is("DirElement");

/** The content of a direct element: literal text (boundary whitespace dropped unless preserved) and expressions. */
const contentParts = (
  content: ReadonlyArray<ExprT>,
  scope: Scope,
  modes: Modes,
  compileExpr: CompileExpr,
  explicit: Bindings,
): ReadonlyArray<Part> =>
  content.flatMap((part): ReadonlyArray<Part> => {
    if (isDirElement(part))
      return [new DirectContent(dirElement(part, scope, compileExpr, explicit))];
    if (!isDirText(part)) return [compileExpr(part, scope)];
    return part.boundary && modes.strip ? [] : [part.value];
  });

const declarations = (namespaces: ReadonlyArray<DirNamespace>): Bindings =>
  namespaces.map(
    (namespace) => [Option.getOrElse(namespace.prefix, () => ""), namespace.uri] as const,
  );

/** A direct element constructor, `<name attr="…">content</name>`. */
export const dirElement = (
  entry: DirElementT,
  outer: Scope,
  compileExpr: CompileExpr,
  enclosing: Bindings = [],
): Code => {
  const scope: Scope = { ...outer, statics: elementScope(outer.statics, entry.namespaces) };
  const modes = modesOf(scope);
  const written = resolve(scope, entry.name, "element");
  const name = qnameOf(written.uri, written.local, entry.name.prefix);
  const attributes = entry.attributes.map((attribute) => {
    const expandedName = resolve(scope, attribute.name, "attribute");
    return {
      name: checkAttributeName(
        qnameOf(expandedName.uri, expandedName.local, attribute.name.prefix),
        attribute.offset,
      ),
      value: attributeValue(attribute.value, scope, compileExpr, attribute.offset),
    };
  });
  const declared = declarations(entry.namespaces);
  // What the constructors around this one declare, this one's own declarations first.
  const explicit: Bindings = [
    ...declared,
    ...enclosing.filter(([path]) => lookup(declared, path) === undefined),
  ];
  const parts = contentParts(entry.content, scope, modes, compileExpr, explicit);
  return (ctx) => {
    const attrs = attributes.map((attribute) =>
      attributeNode(attribute.name, attribute.value(ctx)),
    );
    const content = gather(parts, ctx, modes, false, entry.offset);
    return [buildElement(name, declared, attrs, content, modes, entry.offset, explicit)];
  };
};

/** `element name { … }` */
export const compElement = (
  entry: Extract<ExprT, { readonly _tag: "CompElement" }>,
  scope: Scope,
  compileExpr: CompileExpr,
): Code => {
  const modes = modesOf(scope);
  const name = nameCode(entry.name, scope, "element", compileExpr, entry.offset);
  const body = compileExpr(entry.body, scope);
  return (ctx) => {
    const qName = name(ctx);
    const content = gather([body], ctx, modes, false, entry.offset);
    return [buildElement(qName, [], [], content, modes, entry.offset)];
  };
};

/** `attribute name { … }` */
export const compAttribute = (
  entry: Extract<ExprT, { readonly _tag: "CompAttribute" }>,
  scope: Scope,
  compileExpr: CompileExpr,
): Code => {
  const modes = modesOf(scope);
  const name = nameCode(entry.name, scope, "attribute", compileExpr, entry.offset);
  const body = compileExpr(entry.body, scope);
  return (ctx) => {
    const qName = name(ctx);
    return [
      XdmNode.fromAttribute(attributeNode(qName, joined(body(ctx), entry.offset)), modes.options),
    ];
  };
};

/** `document { … }` */
export const compDocument = (
  entry: Extract<ExprT, { readonly _tag: "CompDocument" }>,
  scope: Scope,
  compileExpr: CompileExpr,
): Code => {
  const modes = modesOf(scope);
  const body = compileExpr(entry.body, scope);
  return (ctx) => {
    const content = gather([body], ctx, modes, true, entry.offset);
    return [
      XdmNode.fromDocument(
        Nodes.document(Option.none(), Option.none(), content.children),
        modes.options,
      ),
    ];
  };
};

/** `text { … }`: no node for an empty sequence. */
export const compText = (
  entry: Extract<ExprT, { readonly _tag: "CompText" }>,
  scope: Scope,
  compileExpr: CompileExpr,
): Code => {
  const modes = modesOf(scope);
  const body = compileExpr(entry.body, scope);
  return (ctx) => {
    return Array.fromOption(
      Option.map(joinedOrNone(body(ctx), entry.offset), (text) =>
        XdmNode.fromText(text, modes.options),
      ),
    );
  };
};

const commentNode = (data: string, modes: Modes, offset: number): XdmNode =>
  data.includes("--") || data.endsWith("-")
    ? raise("XQDY0072", `a comment can't contain "--" or end with "-"`, offset)
    : XdmNode.fromComment(Nodes.comment(data), modes.options);

/** `comment { … }` */
export const compComment = (
  entry: Extract<ExprT, { readonly _tag: "CompComment" }>,
  scope: Scope,
  compileExpr: CompileExpr,
): Code => {
  const modes = modesOf(scope);
  const body = compileExpr(entry.body, scope);
  return (ctx) => [commentNode(joined(body(ctx), entry.offset), modes, entry.offset)];
};

/** `<!-- … -->` */
export const dirComment = (
  entry: Extract<ExprT, { readonly _tag: "DirComment" }>,
  scope: Scope,
): Code => {
  const modes = modesOf(scope);
  return () => [commentNode(entry.value, modes, entry.offset)];
};

const piNode = (target: string, data: string, modes: Modes, offset: number): XdmNode => {
  if (target.toLowerCase() === "xml")
    return raise("XQDY0064", `a processing instruction can't be named "${target}"`, offset);
  const content = data.replace(/^[ \t\r\n]+/, "");
  return content.includes("?>")
    ? raise("XQDY0026", `a processing instruction can't contain "?>"`, offset)
    : XdmNode.fromProcessingInstruction(
        Nodes.processingInstruction(target, content),
        modes.options,
      );
};

/** `processing-instruction target { … }` */
export const compPI = (
  entry: Extract<ExprT, { readonly _tag: "CompPI" }>,
  scope: Scope,
  compileExpr: CompileExpr,
): Code => {
  const modes = modesOf(scope);
  const target = ncnameCode(entry.target, scope, compileExpr, "target", entry.offset);
  const body = compileExpr(entry.body, scope);
  return (ctx) => {
    const targetText = target(ctx);
    return [piNode(targetText, joined(body(ctx), entry.offset), modes, entry.offset)];
  };
};

/** `<?target … ?>` */
export const dirPI = (entry: Extract<ExprT, { readonly _tag: "DirPI" }>, scope: Scope): Code => {
  const modes = modesOf(scope);
  return () => [piNode(entry.target, entry.value, modes, entry.offset)];
};

/** `namespace prefix { uri }` */
export const compNamespace = (
  entry: Extract<ExprT, { readonly _tag: "CompNamespace" }>,
  scope: Scope,
  compileExpr: CompileExpr,
): Code => {
  const modes = modesOf(scope);
  const prefix = ncnameCode(entry.prefix, scope, compileExpr, "prefix", entry.offset);
  const uri = compileExpr(entry.uri, scope);
  return (ctx) => {
    const prefixText = prefix(ctx);
    const joinedText = joined(uri(ctx), entry.offset);
    const bad =
      prefixText === "xmlns" ||
      joinedText === Namespaces.xmlns ||
      (prefixText === "xml") !== (joinedText === Namespaces.xml) ||
      joinedText === "";
    return bad
      ? raise(
          "XQDY0101",
          `the prefix "${prefixText}" can't be bound to "${joinedText}"`,
          entry.offset,
        )
      : [XdmNode.fromNamespace({ prefix: prefixText, uri: joinedText }, modes.options)];
  };
};
