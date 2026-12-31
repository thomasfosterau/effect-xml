/**
 * URI reference resolution as RFC 3986 §5.2 specifies it, on the text as
 * written: nothing is normalized or percent-encoded, as `URL` does, so an IRI
 * resolves to an IRI (F&O 3.1 `fn:resolve-uri` and the base URIs of nodes).
 */
import * as Option from "effect/Option";

/** RFC 3986 appendix B: scheme, authority, path, query, fragment. */
const parts = /^(?:([^:/?#]+):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s;

const scheme = /^[A-Za-z][A-Za-z0-9+.-]*$/;

interface Parts {
  readonly scheme: Option.Option<string>;
  readonly authority: Option.Option<string>;
  readonly path: string;
  readonly query: Option.Option<string>;
  readonly fragment: Option.Option<string>;
}

const split = (uri: string): Parts => {
  // The pattern matches every string (all its groups are optional or total).
  const match = parts.exec(uri);
  const group = (index: number) => Option.fromUndefinedOr(match?.[index]);
  return {
    scheme: group(1),
    authority: group(2),
    path: match?.[3] ?? "",
    query: group(4),
    fragment: group(5),
  };
};

const isScheme = (text: string): boolean => scheme.test(text);

/** Whether `uri` begins with a scheme (`scheme ":"`), as an absolute URI does. */
export const hasScheme = (uri: string): boolean => Option.exists(split(uri).scheme, isScheme);

/**
 * Whether `reference` is a URI reference as far as its structure goes: a
 * relative-path reference's first segment may not hold a ":" (it would read as
 * a scheme), a scheme must be well formed and a "%" must begin an escape.
 */
export const isReference = (reference: string): boolean => {
  if (/%(?![0-9A-Fa-f]{2})/.test(reference)) return false;
  const splitResult = split(reference);
  if (Option.isSome(splitResult.scheme)) return isScheme(splitResult.scheme.value);
  return (
    Option.isSome(splitResult.authority) ||
    splitResult.path.startsWith("/") ||
    !splitResult.path.split("/")[0]?.includes(":")
  );
};

/** RFC 3986 §5.2.4: drop "." and ".." segments from a path. */
const removeDotSegments = (path: string): string => {
  const out: Array<string> = [];
  const segments = path.split("/");
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === ".") {
      if (last) out.push("");
    } else if (segment === "..") {
      if (out.length > 1 || (out.length === 1 && out[0] !== "")) out.pop();
      if (last) out.push("");
    } else out.push(segment);
  });
  return out.join("/");
};

/** RFC 3986 §5.2.3: merge a relative path with the base's. */
const merge = (base: Parts, path: string): string =>
  Option.isSome(base.authority) && base.path === ""
    ? `/${path}`
    : `${base.path.slice(0, base.path.lastIndexOf("/") + 1)}${path}`;

const around = (part: Option.Option<string>, before: string, after: string): string =>
  Option.match(part, { onNone: () => "", onSome: (value) => `${before}${value}${after}` });

const recompose = (part: Parts): string =>
  `${around(part.scheme, "", ":")}${around(part.authority, "//", "")}${part.path}${around(part.query, "?", "")}${around(part.fragment, "#", "")}`;

/**
 * RFC 3986 §5.2.2: resolve `reference` against `base`; an absolute reference is
 * returned as written. `None` if the reference is not one (see {@link isReference}) or the base has no scheme.
 */
export const resolveReference = (reference: string, base: string): Option.Option<string> => {
  if (!isReference(reference)) return Option.none();
  const firstParts = split(reference);
  // An absolute reference stands as written (F&O 3.1 `fn:resolve-uri`).
  if (Option.isSome(firstParts.scheme)) return Option.some(reference);
  const secondParts = split(base);
  if (!isReference(base) || !Option.exists(secondParts.scheme, isScheme)) return Option.none();
  const target = (): Parts => {
    if (Option.isSome(firstParts.authority)) {
      return {
        ...firstParts,
        scheme: secondParts.scheme,
        path: removeDotSegments(firstParts.path),
      };
    }
    if (firstParts.path === "") {
      return {
        ...secondParts,
        query: Option.orElse(firstParts.query, () => secondParts.query),
        fragment: firstParts.fragment,
      };
    }
    const path = firstParts.path.startsWith("/")
      ? removeDotSegments(firstParts.path)
      : removeDotSegments(merge(secondParts, firstParts.path));
    return {
      scheme: secondParts.scheme,
      authority: secondParts.authority,
      path,
      query: firstParts.query,
      fragment: firstParts.fragment,
    };
  };
  return Option.some(recompose(target()));
};
