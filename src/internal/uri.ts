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
  const m = parts.exec(uri);
  const group = (i: number) => Option.fromUndefinedOr(m?.[i]);
  return {
    scheme: group(1),
    authority: group(2),
    path: m?.[3] ?? "",
    query: group(4),
    fragment: group(5),
  };
};

const isScheme = (s: string): boolean => scheme.test(s);

/** Whether `uri` begins with a scheme (`scheme ":"`), as an absolute URI does. */
export const hasScheme = (uri: string): boolean => Option.exists(split(uri).scheme, isScheme);

/**
 * Whether `reference` is a URI reference as far as its structure goes: a
 * relative-path reference's first segment may not hold a ":" (it would read as
 * a scheme), a scheme must be well formed and a "%" must begin an escape.
 */
export const isReference = (reference: string): boolean => {
  if (/%(?![0-9A-Fa-f]{2})/.test(reference)) return false;
  const p = split(reference);
  if (Option.isSome(p.scheme)) return isScheme(p.scheme.value);
  return (
    Option.isSome(p.authority) || p.path.startsWith("/") || !p.path.split("/")[0]?.includes(":")
  );
};

/** RFC 3986 §5.2.4: drop "." and ".." segments from a path. */
const removeDotSegments = (path: string): string => {
  const out: Array<string> = [];
  const segments = path.split("/");
  segments.forEach((segment, i) => {
    const last = i === segments.length - 1;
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
  Option.match(part, { onNone: () => "", onSome: (v) => `${before}${v}${after}` });

const recompose = (p: Parts): string =>
  `${around(p.scheme, "", ":")}${around(p.authority, "//", "")}${p.path}${around(p.query, "?", "")}${around(p.fragment, "#", "")}`;

/**
 * RFC 3986 §5.2.2: resolve `reference` against `base`; an absolute reference is
 * returned as written. `None` if the reference is not one (see {@link isReference}) or the base has no scheme.
 */
export const resolveReference = (reference: string, base: string): Option.Option<string> => {
  if (!isReference(reference)) return Option.none();
  const r = split(reference);
  // An absolute reference stands as written (F&O 3.1 `fn:resolve-uri`).
  if (Option.isSome(r.scheme)) return Option.some(reference);
  const b = split(base);
  if (!isReference(base) || !Option.exists(b.scheme, isScheme)) return Option.none();
  const target = (): Parts => {
    if (Option.isSome(r.authority)) {
      return { ...r, scheme: b.scheme, path: removeDotSegments(r.path) };
    }
    if (r.path === "") {
      return { ...b, query: Option.orElse(r.query, () => b.query), fragment: r.fragment };
    }
    const path = r.path.startsWith("/")
      ? removeDotSegments(r.path)
      : removeDotSegments(merge(b, r.path));
    return { scheme: b.scheme, authority: b.authority, path, query: r.query, fragment: r.fragment };
  };
  return Option.some(recompose(target()));
};
