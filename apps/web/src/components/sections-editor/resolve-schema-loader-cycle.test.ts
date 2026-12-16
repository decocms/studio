import { describe, expect, test } from "bun:test";
import { type LiveMeta, resolveSchema } from "./resolve-schema";

const GROUPS = ["header", "footer", "product", "cart", "search", "account"];
const LOADER = "site/loaders/texts.ts";
const LOADER_REF = `#/definitions/${btoa(LOADER)}`;

/**
 * A loader that returns the section's own texts type: every group is
 * `Resolvable | <inline data> | $ref texts.ts loader`, and the loader's `texts`
 * prop is the whole type again.
 */
function selfReferencingLoaderMeta(): LiveMeta {
  const texts = {
    type: "object",
    properties: Object.fromEntries(
      GROUPS.map((group) => [
        group,
        {
          anyOf: [
            { $ref: "#/definitions/Resolvable" },
            {
              type: "object",
              title: "Inline data",
              properties: {
                title: { type: "string" },
                placeholder: { type: "string" },
              },
            },
            { $ref: LOADER_REF },
          ],
        },
      ]),
    ),
  };
  const textsProp = {
    anyOf: [{ $ref: "#/definitions/Resolvable" }, texts, { $ref: LOADER_REF }],
  };
  return {
    manifest: {
      blocks: {
        sections: {
          "site/sections/Checkout.tsx": { $ref: "#/definitions/Checkout" },
        },
        loaders: { [LOADER]: { $ref: LOADER_REF } },
      },
    },
    schema: {
      definitions: {
        Checkout: { type: "object", properties: { texts: textsProp } },
        [btoa(LOADER)]: {
          type: "object",
          title: LOADER,
          required: ["__resolveType"],
          properties: {
            __resolveType: {
              type: "string",
              enum: [LOADER],
              default: LOADER,
            },
            texts: textsProp,
          },
        },
        Resolvable: {
          type: "object",
          title: "Select from saved",
          required: ["__resolveType"],
          additionalProperties: true,
          properties: { __resolveType: { type: "string" } },
        },
      },
    },
  };
}

describe("resolveSchema: a loader that is a branch of its own return type's fields", () => {
  test("resolves quickly and finitely", () => {
    const start = performance.now();
    const s = resolveSchema(
      "site/sections/Checkout.tsx",
      selfReferencingLoaderMeta(),
    );
    expect(performance.now() - start).toBeLessThan(5000);
    expect(JSON.stringify(s).length).toBeLessThan(50_000);
    const texts = s?.properties?.texts;
    expect(Object.keys(texts?.properties ?? {})).toEqual(
      expect.arrayContaining(GROUPS),
    );
    expect(texts?.properties?.header?.properties?.placeholder?.type).toBe(
      "string",
    );
  });
});
