import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as String from "effect/String";
import type { HtmlDocumentMode } from "../../Html/Node.ts";

// Public identifier prefixes that put the document into quirks mode
// (WHATWG "the initial insertion mode"), lowercased: the match is ASCII
// case-insensitive.
const QUIRKY_PUBLIC_PREFIXES = [
  "+//silmaril//dtd html pro v0r11 19970101//",
  "-//as//dtd html 3.0 aswedit + extensions//",
  "-//advasoft ltd//dtd html 3.0 aswedit + extensions//",
  "-//ietf//dtd html 2.0 level 1//",
  "-//ietf//dtd html 2.0 level 2//",
  "-//ietf//dtd html 2.0 strict level 1//",
  "-//ietf//dtd html 2.0 strict level 2//",
  "-//ietf//dtd html 2.0 strict//",
  "-//ietf//dtd html 2.0//",
  "-//ietf//dtd html 2.1e//",
  "-//ietf//dtd html 3.0//",
  "-//ietf//dtd html 3.2 final//",
  "-//ietf//dtd html 3.2//",
  "-//ietf//dtd html 3//",
  "-//ietf//dtd html level 0//",
  "-//ietf//dtd html level 1//",
  "-//ietf//dtd html level 2//",
  "-//ietf//dtd html level 3//",
  "-//ietf//dtd html strict level 0//",
  "-//ietf//dtd html strict level 1//",
  "-//ietf//dtd html strict level 2//",
  "-//ietf//dtd html strict level 3//",
  "-//ietf//dtd html strict//",
  "-//ietf//dtd html//",
  "-//metrius//dtd metrius presentational//",
  "-//microsoft//dtd internet explorer 2.0 html strict//",
  "-//microsoft//dtd internet explorer 2.0 html//",
  "-//microsoft//dtd internet explorer 2.0 tables//",
  "-//microsoft//dtd internet explorer 3.0 html strict//",
  "-//microsoft//dtd internet explorer 3.0 html//",
  "-//microsoft//dtd internet explorer 3.0 tables//",
  "-//netscape comm. corp.//dtd html//",
  "-//netscape comm. corp.//dtd strict html//",
  "-//o'reilly and associates//dtd html 2.0//",
  "-//o'reilly and associates//dtd html extended 1.0//",
  "-//o'reilly and associates//dtd html extended relaxed 1.0//",
  "-//sq//dtd html 2.0 hotmetal + extensions//",
  "-//softquad software//dtd hotmetal pro 6.0::19990601::extensions to html 4.0//",
  "-//softquad//dtd hotmetal pro 4.0::19971010::extensions to html 4.0//",
  "-//spyglass//dtd html 2.0 extended//",
  "-//sun microsystems corp.//dtd hotjava html//",
  "-//sun microsystems corp.//dtd hotjava strict html//",
  "-//w3c//dtd html 3 1995-03-24//",
  "-//w3c//dtd html 3.2 draft//",
  "-//w3c//dtd html 3.2 final//",
  "-//w3c//dtd html 3.2//",
  "-//w3c//dtd html 3.2s draft//",
  "-//w3c//dtd html 4.0 frameset//",
  "-//w3c//dtd html 4.0 transitional//",
  "-//w3c//dtd html experimental 19960712//",
  "-//w3c//dtd html experimental 970421//",
  "-//w3c//dtd w3 html//",
  "-//w3o//dtd w3 html 3.0//",
  "-//webtechs//dtd mozilla html 2.0//",
  "-//webtechs//dtd mozilla html//",
];

const HTML401_FRAMESET = "-//w3c//dtd html 4.01 frameset//";
const HTML401_TRANSITIONAL = "-//w3c//dtd html 4.01 transitional//";

/** A DOCTYPE identifier as a lexer event (`null` when absent) or a SAX event has it. */
export const identifier = (id: Option.Option<string> | string | null): Option.Option<string> =>
  Option.isOption(id) ? id : Option.fromNullOr(id);

/**
 * The document mode a DOCTYPE sets (WHATWG "the initial insertion mode").
 */
export const documentModeOf = (
  forceQuirks: boolean,
  name: string,
  publicId: Option.Option<string>,
  systemId: Option.Option<string>,
): HtmlDocumentMode => {
  if (forceQuirks || name.toLowerCase() !== "html") return "quirks";
  const firstOrNull = Option.getOrNull(Option.map(publicId, String.toLowerCase));
  const secondOrNull = Option.getOrNull(Option.map(systemId, String.toLowerCase));
  if (
    firstOrNull === "-//w3o//dtd w3 html strict 3.0//en//" ||
    firstOrNull === "-/w3c/dtd html 4.0 transitional/en" ||
    firstOrNull === "html" ||
    secondOrNull === "http://www.ibm.com/data/dtd/v11/ibmxhtml1-transitional.dtd"
  ) {
    return "quirks";
  }
  if (firstOrNull === null) return "no-quirks";
  if (Array.some(QUIRKY_PUBLIC_PREFIXES, (prefix) => firstOrNull.startsWith(prefix)))
    return "quirks";
  const html401 =
    firstOrNull.startsWith(HTML401_FRAMESET) || firstOrNull.startsWith(HTML401_TRANSITIONAL);
  if (html401 && secondOrNull === null) return "quirks";
  if (
    html401 ||
    firstOrNull.startsWith("-//w3c//dtd xhtml 1.0 frameset//") ||
    firstOrNull.startsWith("-//w3c//dtd xhtml 1.0 transitional//")
  ) {
    return "limited-quirks";
  }
  return "no-quirks";
};
