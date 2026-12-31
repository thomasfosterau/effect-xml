/**
 * `fn:parse-xml` and `fn:parse-xml-fragment` (F&O 3.1 §14.6): text parsed
 * with the library's own XML parser (as `Xml.parse` does, the DOCTYPE's
 * internal subset read past unless the evaluation's `dtd` option is
 * `"internal"`), as a document node with the static base URI as its base URI
 * and no document URI. Text that is not well-formed (or, for a fragment, not
 * a well-formed external parsed entity) is `err:FODC0006`.
 */
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type { Limits } from "../../../Limits.ts";
import type { XmlDocument } from "../../../Xml/Node.ts";
import { xqueryError, type XQueryError } from "../../../XQuery/Error.ts";
import { document } from "../../nodes.ts";
import { maybe } from "../../optional.ts";
import { buildStrictly } from "../../xmlBuilder.ts";
import { XdmNode } from "../node.ts";
import type { ParseXml } from "./runtime.ts";

/** The element a fragment is parsed inside, so that it may have any number of top-level nodes. */
const WRAPPER = "fragment";

/**
 * A text declaration (XML 1.0 §4.3.1): an optional version, then a
 * required encoding, and no `standalone`.
 */
const TEXT_DECLARATION =
  /^<\?xml(?:\s+version\s*=\s*(["'])1\.\d+\1)?\s+encoding\s*=\s*(["'])[A-Za-z][\w.-]*\2\s*\?>/;

const notWellFormed = (reason: string): XQueryError =>
  xqueryError("FODC0006", `the text is not well-formed XML: ${reason}`);

/** A fragment's content: the text without its text declaration, if it has a valid one. */
const fragmentContent = (text: string): Result.Result<string, XQueryError> => {
  const declaration = TEXT_DECLARATION.exec(text);
  if (declaration !== null) return Result.succeed(text.slice(declaration[0].length));
  return /^<\?xml[\s?]/.test(text)
    ? Result.fail(notWellFormed("an invalid text declaration"))
    : Result.succeed(text);
};

const parse = (
  text: string,
  limits: Partial<Limits>,
  dtd: "ignore" | "internal",
): Result.Result<XmlDocument, XQueryError> =>
  Result.mapError(buildStrictly({ chunks: [text] }, { limits, dtd }), (saxError) =>
    notWellFormed(saxError.message),
  );

/** The parser of an evaluation with these limits, that treats a document's internal DTD subset as `dtd` says. */
export const xmlParser =
  (limits: Partial<Limits>, dtd: "ignore" | "internal"): ParseXml =>
  (kind, text, baseUri) => {
    const options = maybe("baseUri", Option.getOrUndefined(baseUri));
    if (kind === "document")
      return Result.map(parse(text, limits, dtd), (doc) => [XdmNode.fromDocument(doc, options)]);
    return fragmentContent(text).pipe(
      Result.flatMap((content) => parse(`<${WRAPPER}>${content}</${WRAPPER}>`, limits, "ignore")),
      Result.map((doc) => [
        XdmNode.fromDocument(document(Option.none(), Option.none(), doc.root.children), options),
      ]),
    );
  };
