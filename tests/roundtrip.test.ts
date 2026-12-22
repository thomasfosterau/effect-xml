import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Eq from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe } from "vite-plus/test";
import { it } from "@effect/vitest";
import { Xml } from "../src/index.ts";
import { QName } from "../src/Name.ts";

const oneOf = <const A extends ReadonlyArray<string>>(values: A) =>
  Arbitrary.schema(Schema.Literals(values));

const choose = <A>(
  options: Arr.NonEmptyReadonlyArray<Arbitrary.Arbitrary<A>>,
): Arbitrary.Arbitrary<A> =>
  Arbitrary.flatMap(
    oneOf(Arr.map(options, (_, i) => `${i}`)),
    (i) => options[Number(i)] ?? Arr.headNonEmpty(options),
  );

const stringOf = (chars: ReadonlyArray<string>, maxLength = 8) =>
  Arbitrary.map(Arbitrary.array(oneOf(chars), { maxLength }), Arr.join(""));

// Characters the writer must escape, whitespace that attribute-value normalization would change,
// and a character outside the BMP.
const textChars = ["a", "z", " ", "<", ">", "&", '"', "'", "\t", "\n", "\r", "]", "é", "😀"];
// Comments, CDATA and PIs can't escape: keep out "-", "]" and "?" so no generated value ends them.
const literalChars = ["a", "z", " ", "<", ">", "&", "é"];

const names = oneOf(["a", "b", "item", "x-y", "z.1", "_n"]);

const text = Arbitrary.map(stringOf(textChars), (data) => new Xml.XmlText({ data }));
const cdata = Arbitrary.map(stringOf(literalChars), (data) => new Xml.XmlCData({ data }));
const comment = Arbitrary.map(stringOf(literalChars), (data) => new Xml.XmlComment({ data }));
const pi = Arbitrary.map(
  Arbitrary.all([
    oneOf(["pi", "target", "x-y"]),
    stringOf(Arr.filter(literalChars, (c) => c !== " ")),
  ]),
  ([target, data]) => new Xml.XmlProcessingInstruction({ target, data }),
);

const attributes = Arbitrary.map(
  Arbitrary.array(Arbitrary.all([names, stringOf(textChars)]), { maxLength: 3 }),
  (pairs) =>
    Arr.map(
      Arr.dedupeWith(pairs, ([a], [b]) => a === b),
      ([name, value]) => new Xml.XmlAttribute({ name: QName.simple(name), value }),
    ),
);

const isText = Schema.is(Xml.XmlText);

// The parser reports one text node per run of character data, so adjacent texts are merged and
// empty ones dropped.
const normalize = (children: ReadonlyArray<Xml.XmlNode>): Array<Xml.XmlNode> =>
  Arr.reduce(children, Arr.empty<Xml.XmlNode>(), (out, node) => {
    if (!isText(node)) return Arr.append(out, node);
    if (node.data === "") return out;
    return Option.match(Option.filter(Arr.last(out), isText), {
      onNone: () => Arr.append(out, node),
      onSome: (last) =>
        Arr.append(Arr.dropRight(out, 1), new Xml.XmlText({ data: last.data + node.data })),
    });
  });

const element = (depth: number): Arbitrary.Arbitrary<Xml.XmlElement> => {
  const leaves: Arr.NonEmptyReadonlyArray<Arbitrary.Arbitrary<Xml.XmlNode>> = [
    text,
    cdata,
    comment,
    pi,
  ];
  const child = depth === 0 ? choose(leaves) : choose([...leaves, element(depth - 1)]);
  return Arbitrary.map(
    Arbitrary.all([names, attributes, Arbitrary.array(child, { maxLength: 4 })]),
    ([name, attrs, children]) =>
      new Xml.XmlElement({
        name: QName.simple(name),
        attributes: attrs,
        children: normalize(children),
      }),
  );
};

describe("DOM round trip", () => {
  it.effect.prop("Xml.parse reads back what Xml.serialize writes", [element(3)], ([root]) =>
    Effect.gen(function* () {
      const doc = yield* Xml.parse(Xml.serialize(root));
      return Eq.equals(doc.root, root);
    }),
  );

  it.effect.prop("serializing a parsed document is a fixed point", [element(3)], ([root]) =>
    Effect.gen(function* () {
      const once = Xml.serialize((yield* Xml.parse(Xml.serialize(root))).root);
      const twice = Xml.serialize((yield* Xml.parse(once)).root);
      return twice === once;
    }),
  );
});
