/**
 * Static analysis: builds the static context from the host's options and
 * the prolog, and checks the query against it (XQuery 3.1 §2.2.3.1, §4).
 *
 * The checks are the static errors that need no schema and no evaluation:
 *
 * - names: `XPST0081` (an unbound prefix), `XPST0008` (an undeclared
 *   variable, or an unknown type or schema declaration in a node test),
 *   `XPST0017` (no function with that name and arity), `XPST0051` /
 *   `XPST0080` (an unknown or unusable type in a sequence type or cast);
 * - direct constructors: `XQST0040` (duplicate attributes), `XQST0070` /
 *   `XQST0071` / `XQST0085` (namespace declaration attributes);
 * - FLWOR and functions: `XQST0039`, `XQST0089`, `XQST0094`, `XQST0103`;
 * - the prolog: duplicate setters and declarations (`XQST0032`, `XQST0033`,
 *   `XQST0034`, `XQST0038`, `XQST0047`, `XQST0049`, `XQST0055`,
 *   `XQST0065` … `XQST0069`, `XQST0099`, `XQST0111`, `XQST0114`), reserved
 *   namespaces (`XQST0045`, `XQST0060`, `XQST0070`), library modules
 *   (`XQST0048`), the version declaration (`XQST0031`, `XQST0087`),
 *   decimal formats (`XQST0097`) and options (`XQST0108` … `XQST0110`).
 *
 * Names in the namespaces of imported modules and schemas are not checked:
 * the analysis cannot see what those declare.
 *
 * Names are not rewritten: the evaluator resolves them with
 * {@link resolveName} against the same {@link Scope}, so the tree it gets is
 * the one the parser built.
 */
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type {
  Annotation,
  ComputedName as ComputedNameT,
  ComputedNCName as ComputedNCNameT,
  Axis,
  Clause as ClauseT,
  DirAttribute,
  DirNamespace,
  EQName,
  ForBinding,
  KeySpecifier as KeySpecifierT,
  NodeTest as NodeTestT,
  Param,
  SequenceType as SequenceTypeT,
  SingleType,
} from "./ast.ts";
import {
  Clause,
  ComputedName,
  ComputedNCName,
  Expr,
  ItemType,
  KeySpecifier,
  NodeTest,
  SequenceType,
} from "./ast.ts";
import { accepts, builtinArities, clark, Namespaces, xsType } from "./builtins.ts";
import type { StaticContext } from "./context.ts";
import { codepointCollation } from "./context.ts";
import type { StaticError } from "./errors.ts";
import { staticError } from "./errors.ts";
import { isUcaUri, ucaCollation } from "../uca.ts";

/** Static errors, in the order they were found. */
export type Errors = ReadonlyArray<StaticError>;

/** No errors. */
export const none: Errors = [];

/** What a name denotes, which decides its default namespace. */
export type NameKind = "element" | "type" | "function" | "attribute" | "variable" | "other";

/** An expanded name: a namespace URI (`""` for none) and a local name. */
export interface ExpandedName {
  readonly uri: string;
  readonly local: string;
}

/** The static context at a point in the query: the prolog's, plus direct constructors' namespaces and local variables. */
export interface Scope {
  readonly context: StaticContext;
  readonly namespaces: HashMap.HashMap<string, string>;
  readonly defaultElementNamespace: string;
  readonly variables: HashSet.HashSet<string>;
}

/** The scope a module's body (or an XPath expression) starts in. */
export const scopeOf = (context: StaticContext): Scope => ({
  context,
  namespaces: context.namespaces,
  defaultElementNamespace: context.defaultElementNamespace,
  variables: context.variables,
});

const defaultNamespace = (scope: Scope, kind: NameKind): string =>
  kind === "element" || kind === "type"
    ? scope.defaultElementNamespace
    : kind === "function"
      ? scope.context.defaultFunctionNamespace
      : "";

/** Resolve a name as written against the in-scope namespaces: `XPST0081` if its prefix is unbound. */
export const resolveName = (
  scope: Scope,
  name: EQName,
  kind: NameKind,
): Result.Result<ExpandedName, StaticError> =>
  Option.match(name.uri, {
    onSome: (uri) =>
      uri === Namespaces.xmlns
        ? Result.fail(
            staticError("XQST0070", `no name can be in the namespace "${uri}"`, name.offset),
          )
        : Result.succeed({ uri, local: name.local }),
    onNone: () =>
      Option.match(name.prefix, {
        onNone: () => Result.succeed({ uri: defaultNamespace(scope, kind), local: name.local }),
        onSome: (prefix) =>
          Option.match(HashMap.get(scope.namespaces, prefix), {
            onNone: () =>
              Result.fail(
                staticError("XPST0081", `the prefix "${prefix}" is not bound`, name.offset),
              ),
            onSome: (uri) => Result.succeed({ uri, local: name.local }),
          }),
      }),
  });

/** An expanded name's key in the static context's tables: its Clark name. */
export const keyOf = (expandedName: ExpandedName): string =>
  clark(expandedName.uri, expandedName.local);

/** A name as written, for messages. */
export const show = (eqName: EQName): string =>
  Option.match(eqName.uri, {
    onSome: (uri) => `Q{${uri}}${eqName.local}`,
    onNone: () =>
      Option.match(eqName.prefix, {
        onNone: () => eqName.local,
        onSome: (path) => `${path}:${eqName.local}`,
      }),
  });

const isOpaque = (scope: Scope, expandedName: ExpandedName): boolean =>
  HashSet.has(scope.context.opaqueNamespaces, expandedName.uri);

/** Check a name: its prefix must be bound. */
export const nameErrors = (scope: Scope, name: EQName, kind: NameKind): Errors =>
  Result.match(resolveName(scope, name, kind), {
    onFailure: (error) => [error],
    onSuccess: () => none,
  });

/** Resolve a name, then check what it names. */
const withName = (
  scope: Scope,
  name: EQName,
  kind: NameKind,
  check: (n: ExpandedName) => Errors,
): Errors =>
  Result.match(resolveName(scope, name, kind), { onFailure: (error) => [error], onSuccess: check });

/** `scope` with the variables `names` in scope. */
export const bind = (scope: Scope, names: ReadonlyArray<ExpandedName>): Scope => ({
  ...scope,
  variables: Array.reduce(names, scope.variables, (vs, name) => HashSet.add(vs, keyOf(name))),
});

/** Resolve variable names to bind, keeping the ones that resolve. */
const resolveAll = (scope: Scope, names: ReadonlyArray<EQName>): ReadonlyArray<ExpandedName> =>
  names.flatMap((name) =>
    Result.match(resolveName(scope, name, "variable"), {
      onFailure: () => [],
      onSuccess: (expandedName) => [expandedName],
    }),
  );

/** The first name that appears twice in a list, by expanded name. */
const duplicate = (
  scope: Scope,
  names: ReadonlyArray<EQName>,
  kind: NameKind,
): Option.Option<EQName> => {
  const keys = names.map((name) =>
    Result.match(resolveName(scope, name, kind), {
      onFailure: () => `\u0000${show(name)}`,
      onSuccess: keyOf,
    }),
  );
  return Array.findFirst(names, (_, index) => keys.indexOf(keys[index] ?? "") !== index);
};

// Types -----------------------------------------------------------------------

type TypeUse = "item" | "cast" | "declaration";

/** What a type name is: an `xs:` type of some kind, or unknown. */
type TypeKind = "atomic" | "list" | "other" | "unknown";

/** The error code and reason for using a type of `kind` as `use`, if it can't be. */
const typeProblem = (
  use: TypeUse,
  kind: TypeKind,
  local: string,
  xquery: boolean,
): Option.Option<readonly [string, string]> => {
  const castable = kind === "atomic" || kind === "list";
  const unusable = local === "NOTATION" || local === "anyAtomicType" || local === "anySimpleType";
  if (use === "declaration")
    return kind === "unknown" ? Option.some(["XPST0008", "is not a known type"]) : Option.none();
  if (use === "item")
    return kind === "atomic"
      ? Option.none()
      : Option.some(["XPST0051", "is not an atomic or union type"]);
  if (unusable && kind !== "unknown")
    return Option.some(["XPST0080", "can't be the target of a cast"]);
  return castable
    ? Option.none()
    : Option.some([xquery ? "XQST0052" : "XPST0051", "is not a known simple type"]);
};

/** Check a type name: an atomic type in an item type, a castable type in `cast`, any type in an element or attribute test. */
const typeName = (scope: Scope, name: EQName, use: TypeUse): Errors =>
  withName(scope, name, "type", (expandedName) =>
    isOpaque(scope, expandedName)
      ? none
      : Option.match(
          typeProblem(
            use,
            expandedName.uri === Namespaces.xs ? xsType(expandedName.local) : "unknown",
            expandedName.local,
            scope.context.xquery,
          ),
          {
            onNone: () => none,
            onSome: ([code, why]) => [staticError(code, `${show(name)} ${why}`, name.offset)],
          },
        ),
  );

const declaredName = (scope: Scope, name: EQName, kind: NameKind): Errors =>
  withName(scope, name, kind, (expandedName) =>
    isOpaque(scope, expandedName)
      ? none
      : [
          staticError(
            "XPST0008",
            `${show(name)} is not declared in the in-scope schema definitions`,
            name.offset,
          ),
        ],
  );

const optionNames = (scope: Scope, name: Option.Option<EQName>, kind: NameKind): Errors =>
  Option.match(name, { onNone: () => none, onSome: (eqName) => nameErrors(scope, eqName, kind) });

/** The static errors of an item type: unbound prefixes, unknown types and declarations. */
export const itemType = (scope: Scope, target: ItemType): Errors =>
  ItemType.$match(target, {
    AnyItem: () => none,
    AnyKind: () => none,
    Comment: () => none,
    Text: () => none,
    NamespaceNode: () => none,
    AnyMap: () => none,
    AnyArray: () => none,
    ProcessingInstruction: () => none,
    Atomic: ({ name }) => typeName(scope, name, "item"),
    Document: ({ element }) =>
      Option.match(element, { onNone: () => none, onSome: (entry) => itemType(scope, entry) }),
    Element: ({ name, type }) => [
      ...optionNames(scope, name, "element"),
      ...Option.match(type, {
        onNone: () => none,
        onSome: (eqName) => typeName(scope, eqName, "declaration"),
      }),
    ],
    Attribute: ({ name, type }) => [
      ...optionNames(scope, name, "attribute"),
      ...Option.match(type, {
        onNone: () => none,
        onSome: (eqName) => typeName(scope, eqName, "declaration"),
      }),
    ],
    SchemaElement: ({ name }) => declaredName(scope, name, "element"),
    SchemaAttribute: ({ name }) => declaredName(scope, name, "attribute"),
    AnyFunction: ({ annotations }) => annotationErrors(scope, annotations),
    TypedFunction: ({ annotations, parameters, result }) => [
      ...annotationErrors(scope, annotations),
      ...parameters.flatMap((parameter) => sequenceType(scope, parameter)),
      ...sequenceType(scope, result),
    ],
    TypedMap: ({ key, value }) => [...typeName(scope, key, "item"), ...sequenceType(scope, value)],
    TypedArray: ({ member }) => sequenceType(scope, member),
  });

const sequenceType = (scope: Scope, target: SequenceTypeT): Errors =>
  SequenceType.$match(target, {
    EmptySequence: () => none,
    Items: ({ item }) => itemType(scope, item),
  });

/** The static errors of an optional sequence type. */
export const optionalType = (scope: Scope, option: Option.Option<SequenceTypeT>): Errors =>
  Option.match(option, { onNone: () => none, onSome: (item) => sequenceType(scope, item) });

const singleType = (scope: Scope, target: SingleType): Errors =>
  typeName(scope, target.name, "cast");

/** The namespaces nothing may be declared in (XQST0045). */
export const reservedNamespaces: ReadonlyArray<string> = [
  Namespaces.fn,
  Namespaces.xml,
  Namespaces.xs,
  Namespaces.xsi,
  Namespaces.math,
  Namespaces.map,
  Namespaces.array,
];

/** The namespace of unprefixed annotation and option names (XQuery 3.1 §4.15, §4.19). */
const xqueryNamespace = "http://www.w3.org/2012/xquery";

/** An annotation's name: unprefixed names are in {@link xqueryNamespace}. */
export const annotationName = (
  scope: Scope,
  annotation: Annotation,
): Result.Result<ExpandedName, StaticError> =>
  Option.isNone(annotation.name.prefix) && Option.isNone(annotation.name.uri)
    ? Result.succeed({ uri: xqueryNamespace, local: annotation.name.local })
    : resolveName(scope, annotation.name, "other");

/** `%public` or `%private`. */
export const isVisibility = (expandedName: ExpandedName): boolean =>
  expandedName.uri === xqueryNamespace &&
  (expandedName.local === "public" || expandedName.local === "private");

/** `XQST0045`: annotations in a reserved namespace, other than `%public` and `%private`. */
export const annotationErrors = (scope: Scope, annotations: ReadonlyArray<Annotation>): Errors =>
  annotations.flatMap((annotation) =>
    Result.match(annotationName(scope, annotation), {
      onFailure: (error) => [error],
      onSuccess: (expandedName) =>
        (Array.contains(reservedNamespaces, expandedName.uri) ||
          expandedName.uri === xqueryNamespace) &&
        !isVisibility(expandedName)
          ? [
              staticError(
                "XQST0045",
                `the annotation %${show(annotation.name)} is in a reserved namespace`,
                annotation.name.offset,
              ),
            ]
          : none,
    }),
  );

// Expressions -----------------------------------------------------------------

/** The arities `scope` knows for a function: built-in, the host's, or declared in the prolog. */
const aritiesOf = (scope: Scope, key: string) =>
  Option.orElse(HashMap.get(scope.context.functions, key), () => builtinArities(key));

const call = (scope: Scope, name: EQName, arity: number): Errors =>
  withName(scope, name, "function", (expandedName) =>
    isOpaque(scope, expandedName) ||
    Option.exists(aritiesOf(scope, keyOf(expandedName)), (arities) => accepts(arities, arity))
      ? none
      : [
          staticError(
            "XPST0017",
            `no function ${show(name)}#${arity} is in the static context`,
            name.offset,
          ),
        ],
  );

const variable = (scope: Scope, name: EQName, offset: number): Errors =>
  withName(scope, name, "variable", (expandedName) =>
    HashSet.has(scope.variables, keyOf(expandedName)) || isOpaque(scope, expandedName)
      ? none
      : [staticError("XPST0008", `the variable $${show(name)} is not declared`, offset)],
  );

const all = (scope: Scope, es: ReadonlyArray<Expr>): Errors =>
  es.flatMap((entry) => expr(scope, entry));

/** The static errors of an optional expression. */
export const optionalExpr = (scope: Scope, option: Option.Option<Expr>): Errors =>
  Option.match(option, { onNone: () => none, onSome: (item) => expr(scope, item) });

const nodeTest = (scope: Scope, test: NodeTestT, axis: Axis): Errors =>
  NodeTest.$match(test, {
    Name: ({ name }) =>
      nameErrors(
        scope,
        name,
        axis === "attribute" || axis === "namespace" ? "attribute" : "element",
      ),
    Wildcard: ({ wildcard }) =>
      Option.match(wildcard.prefix, {
        onNone: () => none,
        onSome: (prefix) =>
          HashMap.has(scope.namespaces, prefix)
            ? none
            : [staticError("XPST0081", `the prefix "${prefix}" is not bound`, wildcard.offset)],
      }),
    Kind: ({ test: target }) => itemType(scope, target),
  });

const keySpecifier = (scope: Scope, key: KeySpecifierT): Errors =>
  KeySpecifier.$match(key, {
    Name: () => none,
    Integer: () => none,
    Wildcard: () => none,
    Expr: ({ expr: entry }) => expr(scope, entry),
  });

/** The static errors of a parameter list: `XQST0039` for a repeated name, and the parameters' types. */
export const params = (scope: Scope, ps: ReadonlyArray<Param>): Errors => [
  ...Option.match(
    duplicate(
      scope,
      ps.map((param) => param.name),
      "variable",
    ),
    {
      onNone: () => none,
      onSome: (eqName) => [
        staticError("XQST0039", `the parameter $${show(eqName)} is declared twice`, eqName.offset),
      ],
    },
  ),
  ...ps.flatMap((param) => [
    ...nameErrors(scope, param.name, "variable"),
    ...optionalType(scope, param.type),
  ]),
];

/** The variables `catch` binds: `$err:code`, `$err:description`, … */
const catchVariables: ReadonlyArray<ExpandedName> = [
  "code",
  "description",
  "value",
  "module",
  "line-number",
  "column-number",
  "additional",
].map((local) => ({ uri: Namespaces.err, local }));

/** The static errors of an expression in `scope`, in the order they appear. */
export const expr = (scope: Scope, entry: Expr): Errors =>
  Expr.$match(entry, {
    IntegerLiteral: () => none,
    DecimalLiteral: () => none,
    DoubleLiteral: () => none,
    StringLiteral: () => none,
    ContextItem: () => none,
    Placeholder: () => none,
    DirText: () => none,
    DirComment: () => none,
    DirPI: () => none,
    VarRef: ({ name, offset }) => variable(scope, name, offset),
    Sequence: ({ items }) => all(scope, items),
    FunctionCall: ({ name, args }) => [...call(scope, name, args.length), ...all(scope, args)],
    NamedFunctionRef: ({ name, arity }) => call(scope, name, arity),
    InlineFunction: ({ annotations, params: ps, returnType, body, offset }) => [
      ...annotationErrors(scope, annotations),
      ...(annotations.some((annotation) =>
        Result.match(annotationName(scope, annotation), {
          onFailure: () => false,
          onSuccess: isVisibility,
        }),
      )
        ? [staticError("XQST0125", "an inline function can't be %public or %private", offset)]
        : none),
      ...params(scope, ps),
      ...optionalType(scope, returnType),
      ...expr(
        bind(
          scope,
          resolveAll(
            scope,
            ps.map((param) => param.name),
          ),
        ),
        body,
      ),
    ],
    DynamicCall: ({ function: node, args }) => [...expr(scope, node), ...all(scope, args)],
    Filter: ({ base, predicate }) => [...expr(scope, base), ...expr(scope, predicate)],
    Lookup: ({ base, key }) => [...expr(scope, base), ...keySpecifier(scope, key)],
    UnaryLookup: ({ key }) => keySpecifier(scope, key),
    Map: ({ entries }) =>
      entries.flatMap((en) => [...expr(scope, en.key), ...expr(scope, en.value)]),
    SquareArray: ({ members }) => all(scope, members),
    CurlyArray: ({ body }) => expr(scope, body),
    Path: ({ steps }) => all(scope, steps),
    AxisStep: ({ axis, test, predicates, offset }) => [
      ...(axis === "namespace" && scope.context.xquery
        ? [staticError("XQST0134", "XQuery has no namespace axis", offset)]
        : none),
      ...nodeTest(scope, test, axis),
      ...all(scope, predicates),
    ],
    Binary: ({ left, right }) => [...expr(scope, left), ...expr(scope, right)],
    Unary: ({ operand }) => expr(scope, operand),
    InstanceOf: ({ expr: item, type }) => [...expr(scope, item), ...sequenceType(scope, type)],
    TreatAs: ({ expr: item, type }) => [...expr(scope, item), ...sequenceType(scope, type)],
    CastableAs: ({ expr: item, type }) => [...expr(scope, item), ...singleType(scope, type)],
    CastAs: ({ expr: item, type }) => [...expr(scope, item), ...singleType(scope, type)],
    ArrowCall: ({ base, name, args }) => [
      ...expr(scope, base),
      ...call(scope, name, args.length + 1),
      ...all(scope, args),
    ],
    ArrowDynamic: ({ base, function: node, args }) => [
      ...expr(scope, base),
      ...expr(scope, node),
      ...all(scope, args),
    ],
    If: ({ condition, thenBranch, elseBranch }) => all(scope, [condition, thenBranch, elseBranch]),
    Quantified: ({ bindings, satisfies }) => quantified(scope, bindings, satisfies),
    Flwor: ({ clauses, return: ret }) => flwor(scope, clauses, ret),
    Switch: ({ operand, cases, default: data }) => [
      ...expr(scope, operand),
      ...cases.flatMap((switchCase) => [
        ...all(scope, switchCase.operands),
        ...expr(scope, switchCase.result),
      ]),
      ...expr(scope, data),
    ],
    Typeswitch: ({ operand, cases, defaultVariable, default: data }) => [
      ...expr(scope, operand),
      ...cases.flatMap((typeswitchCase) => [
        ...typeswitchCase.types.flatMap((type) => sequenceType(scope, type)),
        ...optionNames(scope, typeswitchCase.variable, "variable"),
        ...expr(
          bind(scope, resolveAll(scope, Option.toArray(typeswitchCase.variable))),
          typeswitchCase.result,
        ),
      ]),
      ...optionNames(scope, defaultVariable, "variable"),
      ...expr(bind(scope, resolveAll(scope, Option.toArray(defaultVariable))), data),
    ],
    TryCatch: ({ body, catches }) => [
      ...expr(scope, body),
      ...catches.flatMap((catchClause) => [
        ...catchClause.tests.flatMap((test) => nodeTest(scope, test, "child")),
        ...expr(bind(scope, catchVariables), catchClause.body),
      ]),
    ],
    Validate: ({ type, body }) => [
      ...Option.match(type, {
        onNone: () => none,
        onSome: (eqName) => typeName(scope, eqName, "declaration"),
      }),
      ...expr(scope, body),
    ],
    Extension: ({ pragmas, body, offset }) => [
      ...pragmas.flatMap((pragma) =>
        Option.isNone(pragma.name.prefix) && Option.isNone(pragma.name.uri)
          ? none
          : nameErrors(scope, pragma.name, "other"),
      ),
      ...Option.match(body, {
        onNone: () => [
          staticError("XQST0079", "no pragma is recognised, and the extension has no body", offset),
        ],
        onSome: (other) => expr(scope, other),
      }),
    ],
    Ordering: ({ body }) => expr(scope, body),
    DirElement: (el) => dirElement(scope, el),
    CompDocument: ({ body }) => expr(scope, body),
    CompText: ({ body }) => expr(scope, body),
    CompComment: ({ body }) => expr(scope, body),
    CompElement: ({ name, body }) => [
      ...computedName(scope, name, "element"),
      ...expr(scope, body),
    ],
    CompAttribute: ({ name, body }) => [
      ...computedName(scope, name, "attribute"),
      ...expr(scope, body),
    ],
    CompNamespace: ({ prefix, uri }) => [...computedNCName(scope, prefix), ...expr(scope, uri)],
    CompPI: ({ target, body }) => [...computedNCName(scope, target), ...expr(scope, body)],
    StringConstructor: ({ parts }) => all(scope, parts),
  });

const computedName = (scope: Scope, name: ComputedNameT, kind: NameKind): Errors =>
  ComputedName.$match(name, {
    Static: ({ name: eqName }) => nameErrors(scope, eqName, kind),
    Dynamic: ({ expr: item }) => expr(scope, item),
  });

const computedNCName = (scope: Scope, name: ComputedNCNameT): Errors =>
  ComputedNCName.$match(name, {
    Static: () => none,
    Dynamic: ({ expr: item }) => expr(scope, item),
  });

/** `some` / `every`: each binding's expression sees the variables bound before it. */
const quantified = (scope: Scope, bindings: ReadonlyArray<ForBinding>, satisfies: Expr): Errors => {
  const { errors, scope: inner } = Array.reduce(
    bindings,
    { errors: none, scope },
    (acc, binding) => ({
      errors: [
        ...acc.errors,
        ...expr(acc.scope, binding.in),
        ...optionalType(acc.scope, binding.type),
        ...nameErrors(acc.scope, binding.name, "variable"),
      ],
      scope: bind(acc.scope, resolveAll(acc.scope, [binding.name])),
    }),
  );
  return [...errors, ...expr(inner, satisfies)];
};

interface Flow {
  readonly errors: Errors;
  readonly scope: Scope;
  /** The variables the FLWOR's own clauses have bound so far (`group by` may only name these). */
  readonly bound: HashSet.HashSet<string>;
}

/** Bind variables in a FLWOR clause: in scope, and bound by the FLWOR. */
const flowBind = (flow: Flow, errors: Errors, scope: Scope, names: ReadonlyArray<EQName>): Flow => {
  const resolvedNames = resolveAll(scope, names);
  return {
    errors: [...flow.errors, ...errors],
    scope: bind(scope, resolvedNames),
    bound: Array.reduce(resolvedNames, flow.bound, (accumulated, resolvedName) =>
      HashSet.add(accumulated, keyOf(resolvedName)),
    ),
  };
};

const sameVariable = (scope: Scope, firstEqName: EQName, secondEqName: EQName): boolean =>
  Result.match(
    Result.all([
      resolveName(scope, firstEqName, "variable"),
      resolveName(scope, secondEqName, "variable"),
    ]),
    {
      onFailure: () => false,
      onSuccess: ([firstExpandedName, secondExpandedName]) =>
        keyOf(firstExpandedName) === keyOf(secondExpandedName),
    },
  );

const forBinding = (flow: Flow, other: ForBinding): Flow => {
  const { scope } = flow;
  const position = Option.toArray(other.position);
  return flowBind(
    flow,
    [
      ...expr(scope, other.in),
      ...optionalType(scope, other.type),
      ...nameErrors(scope, other.name, "variable"),
      ...position.flatMap((eqName) => [
        ...nameErrors(scope, eqName, "variable"),
        ...(sameVariable(scope, other.name, eqName)
          ? [
              staticError(
                "XQST0089",
                `$${show(eqName)} is both the range and the positional variable`,
                eqName.offset,
              ),
            ]
          : none),
      ]),
    ],
    scope,
    [other.name, ...position],
  );
};

type ClauseWindow = Extract<ClauseT, { readonly _tag: "Window" }>;

/** The variables a window condition binds. */
const conditionVars = (cond: ClauseWindow["start"]): ReadonlyArray<EQName> =>
  [cond.vars.current, cond.vars.position, cond.vars.previous, cond.vars.next].flatMap((option) =>
    Option.toArray(option),
  );

/** A window clause: the start condition sees its own variables, the end condition the start's and its own. */
const windowClause = (flow: Flow, window: ClauseWindow): Flow => {
  const { scope } = flow;
  const startScope = bind(scope, resolveAll(scope, conditionVars(window.start)));
  const names = [
    window.name,
    ...conditionVars(window.start),
    ...Option.toArray(window.end).flatMap(conditionVars),
  ];
  return flowBind(
    flow,
    [
      ...expr(scope, window.in),
      ...optionalType(scope, window.type),
      ...names.flatMap((name) => nameErrors(scope, name, "variable")),
      ...Option.match(duplicate(scope, names, "variable"), {
        onNone: () => none,
        onSome: (eqName) => [
          staticError(
            "XQST0103",
            `the window variable $${show(eqName)} is bound twice`,
            eqName.offset,
          ),
        ],
      }),
      ...expr(startScope, window.start.when),
      ...Option.match(window.end, {
        onNone: () => none,
        onSome: (end) => expr(bind(startScope, resolveAll(scope, conditionVars(end))), end.when),
      }),
    ],
    scope,
    names,
  );
};

/** `XQST0094`: a grouping variable without a value must name a variable the FLWOR bound. */
const unboundGroupingVariable = (flow: Flow, name: EQName): Errors =>
  Result.match(resolveName(flow.scope, name, "variable"), {
    onFailure: () => none,
    onSuccess: (expandedName) =>
      HashSet.has(flow.bound, keyOf(expandedName))
        ? none
        : [
            staticError(
              "XQST0094",
              `the grouping variable $${show(name)} is not bound by the FLWOR`,
              name.offset,
            ),
          ],
  });

const groupBy = (flow: Flow, current: Extract<ClauseT, { readonly _tag: "GroupBy" }>): Flow =>
  Array.reduce(current.specs, flow, (acc, spec) =>
    flowBind(
      acc,
      [
        ...nameErrors(acc.scope, spec.name, "variable"),
        ...optionalType(acc.scope, spec.type),
        ...Option.match(spec.value, {
          onSome: (value) => expr(flow.scope, value),
          onNone: () => unboundGroupingVariable(acc, spec.name),
        }),
        ...Option.match(spec.collation, {
          onNone: () => none,
          onSome: (uri) => collationErrors(acc.scope, uri, "XQST0076", spec.name.offset),
        }),
      ],
      acc.scope,
      [spec.name],
    ),
  );

const clause = (flow: Flow, current: ClauseT): Flow =>
  Clause.$match(current, {
    For: ({ bindings }) => Array.reduce(bindings, flow, forBinding),
    Let: ({ bindings }) =>
      Array.reduce(bindings, flow, (acc, binding) =>
        flowBind(
          acc,
          [
            ...expr(acc.scope, binding.value),
            ...optionalType(acc.scope, binding.type),
            ...nameErrors(acc.scope, binding.name, "variable"),
          ],
          acc.scope,
          [binding.name],
        ),
      ),
    Window: (window) => windowClause(flow, window),
    Where: ({ condition }) => ({
      ...flow,
      errors: [...flow.errors, ...expr(flow.scope, condition)],
    }),
    GroupBy: (group) => groupBy(flow, group),
    OrderBy: ({ specs, offset }) => ({
      ...flow,
      errors: [
        ...flow.errors,
        ...specs.flatMap((spec) => [
          ...expr(flow.scope, spec.expr),
          ...Option.match(spec.collation, {
            onNone: () => none,
            onSome: (uri) => collationErrors(flow.scope, uri, "XQST0076", offset),
          }),
        ]),
      ],
    }),
    Count: ({ name }) =>
      flowBind(flow, nameErrors(flow.scope, name, "variable"), flow.scope, [name]),
  });

const flwor = (scope: Scope, clauses: ReadonlyArray<ClauseT>, ret: Expr): Errors => {
  const end = Array.reduce(
    clauses,
    { errors: none, scope, bound: HashSet.empty<string>() },
    clause,
  );
  return [...end.errors, ...expr(end.scope, ret)];
};

// Collations ------------------------------------------------------------------

/** The collations every query has: the codepoint collation, HTML ASCII case-insensitive, and the UCA collations the runtime supports. */
const isKnownCollation = (scope: Scope, uri: string): boolean =>
  uri === codepointCollation ||
  uri === "http://www.w3.org/2005/xpath-functions/collation/html-ascii-case-insensitive" ||
  (isUcaUri(uri) && Result.isSuccess(ucaCollation(uri))) ||
  HashSet.has(scope.context.collations, uri);

/** Resolve a collation URI against the base URI; `undefined` if it can't be. */
export const absoluteCollation = (scope: Scope, uri: string): Option.Option<string> =>
  URL.canParse(uri)
    ? Option.some(uri)
    : Option.flatMap(scope.context.baseUri, (base) =>
        URL.canParse(uri, base) ? Option.some(new URL(uri, base).href) : Option.none(),
      );

/** `code` (`XQST0038` in a declaration, `XQST0076` in `order by` / `group by`) if the collation is not known. */
export const collationErrors = (
  scope: Scope,
  uri: string,
  code: string,
  offset: number,
): Errors => {
  return Option.exists(absoluteCollation(scope, uri), (absolute) =>
    isKnownCollation(scope, absolute),
  )
    ? none
    : [staticError(code, `the collation "${uri}" is not supported`, offset)];
};

// Direct element constructors ------------------------------------------------

/** The problem with one namespace declaration attribute, if any. */
const namespaceDeclProblem = (
  dirNamespace: DirNamespace,
): Option.Option<readonly [string, string]> => {
  const prefix = Option.getOrUndefined(dirNamespace.prefix);
  if (prefix === "xmlns" || (prefix === "xml" && dirNamespace.uri !== Namespaces.xml))
    return Option.some(["XQST0070", `the prefix "${prefix}" can't be declared`]);
  if (
    prefix !== "xml" &&
    (dirNamespace.uri === Namespaces.xml || dirNamespace.uri === Namespaces.xmlns)
  )
    return Option.some(["XQST0070", `"${dirNamespace.uri}" can't be bound to a prefix`]);
  return prefix !== undefined && dirNamespace.uri === ""
    ? Option.some(["XQST0085", `the prefix "${prefix}" can't be undeclared`])
    : Option.none();
};

const namespaceDeclErrors = (namespaces: ReadonlyArray<DirNamespace>): Errors => {
  const prefixes = namespaces.map((namespace) => Option.getOrElse(namespace.prefix, () => ""));
  return namespaces.flatMap((namespace, index): Errors => {
    const problem =
      prefixes.indexOf(prefixes[index] ?? "") !== index
        ? Option.some([
            "XQST0071",
            `the namespace ${prefixes[index] || "default"} is declared twice`,
          ] as const)
        : namespaceDeclProblem(namespace);
    return Option.match(problem, {
      onNone: () => none,
      onSome: ([code, why]) => [staticError(code, why, namespace.offset)],
    });
  });
};

/** `scope` with a direct element constructor's namespace declarations in scope. */
export const elementScope = (scope: Scope, namespaces: ReadonlyArray<DirNamespace>): Scope =>
  Array.reduce(namespaces, scope, (accumulated, namespace) =>
    Option.match(namespace.prefix, {
      onNone: () => ({ ...accumulated, defaultElementNamespace: namespace.uri }),
      onSome: (path) => ({
        ...accumulated,
        namespaces: HashMap.set(accumulated.namespaces, path, namespace.uri),
      }),
    }),
  );

const attributeErrors = (scope: Scope, attributes: ReadonlyArray<DirAttribute>): Errors => [
  ...attributes.flatMap((attribute) => [
    ...nameErrors(scope, attribute.name, "attribute"),
    ...all(scope, attribute.value),
  ]),
  ...Option.match(
    duplicate(
      scope,
      attributes.map((attribute) => attribute.name),
      "attribute",
    ),
    {
      onNone: () => none,
      onSome: (eqName) => [
        staticError("XQST0040", `the attribute ${show(eqName)} is given twice`, eqName.offset),
      ],
    },
  ),
];

const dirElement = (scope: Scope, el: Extract<Expr, { readonly _tag: "DirElement" }>): Errors => {
  const inner = elementScope(scope, el.namespaces);
  return [
    ...namespaceDeclErrors(el.namespaces),
    ...nameErrors(inner, el.name, "element"),
    ...attributeErrors(inner, el.attributes),
    ...all(inner, el.content),
  ];
};
