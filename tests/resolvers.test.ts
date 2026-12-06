import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as R from "effect/Record";
import * as Result from "effect/Result";
import { Xml, XQuery, Xsd } from "../src/index.ts";

const XS = `xmlns:xs="http://www.w3.org/2001/XMLSchema"`;
const main = `<xs:schema ${XS}><xs:include schemaLocation="b.xsd"/></xs:schema>`;
const b = `<xs:schema ${XS}><xs:element name="b" type="xs:string"/></xs:schema>`;

layer(Xsd.SchemaResolver.layerStatic({ "s/b.xsd": b }))("Xsd.SchemaResolver", (it) => {
  it.effect("fetches documents when compile has no resolve function", () =>
    Effect.gen(function* () {
      const model = yield* Xsd.compile(main, { location: "s/a.xsd" });
      expect(R.keys(model.elements)).toEqual(["b"]);
    }),
  );

  it.effect("loses to a resolve function", () =>
    Effect.gen(function* () {
      const c = `<xs:schema ${XS}><xs:element name="c" type="xs:string"/></xs:schema>`;
      const model = yield* Xsd.compile(main, {
        location: "s/a.xsd",
        resolve: () => Effect.succeed(c),
      });
      expect(R.keys(model.elements)).toEqual(["c"]);
    }),
  );
});

layer(Xsd.SchemaResolver.layerStatic({}))("Xsd.SchemaResolver without the document", (it) => {
  it.effect("fails with XsdSchemaError", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(Xsd.compile(main, { location: "s/a.xsd" }));
      expect(missing._tag).toBe("XsdSchemaError");
      expect(missing.message).toContain("s/b.xsd was not given");
    }),
  );
});

const n = new Xml.XmlDocument({
  declaration: Option.none(),
  doctype: Option.none(),
  children: [Xml.element("n", [], [Xml.text("7")])],
});

layer(
  XQuery.Resolver.layerStatic({
    documents: { "urn:n": XQuery.XdmNode.fromDocument(n) },
    texts: { "urn:t": "t" },
  }),
)("XQuery.Resolver.layerStatic", (it) => {
  it.effect("serves resources from memory", () =>
    Effect.gen(function* () {
      const items = yield* XQuery.evaluate(`string(doc("urn:n")/n + 1), unparsed-text("urn:t")`);
      expect(
        Arr.filterMap(items, (item) =>
          XQuery.isAtomic(item) ? Result.succeed(XQuery.atomicString(item)) : Result.failVoid,
        ),
      ).toEqual(["8", "t"]);
    }),
  );
});
