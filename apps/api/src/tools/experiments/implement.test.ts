import { describe, expect, it } from "bun:test";
import { buildInstruction } from "./implement";

const experiment = {
  key: "valentine-banner",
  name: "Valentine's Day banner",
  variants: [
    {
      id: "control",
      weight: 50,
      role: "control" as const,
      description: "The banner shows",
    },
    {
      id: "no-banner",
      weight: 50,
      role: "treatment" as const,
      description: "The banner is not rendered",
    },
  ],
};

/** How the frozen SDK was wired. A non-v8 site's prompt names the SDK only to forbid it. */
const SDK_WIRING = [
  "__ab.ready",
  "?__ab=",
  "TestesAB",
  "useExperiment(",
  "registered with the deco-ab-testing Worker",
];

describe("buildInstruction", () => {
  for (const blocksV8 of [true, false]) {
    it(`never points a ${blocksV8 ? "v8" : "non-v8"} site at the ab-testing SDK`, () => {
      const text = buildInstruction(experiment, { blocksV8 });
      for (const surface of SDK_WIRING) {
        expect(text).not.toContain(surface);
      }
      expect(text).toContain(
        "- no-banner (treatment, 50%): The banner is not rendered",
      );
    });
  }

  it("wires a v8 site through the experiments block and its rule", () => {
    const text = buildInstruction(experiment, { blocksV8: true });
    expect(text).toContain("`split-traffic`");
    expect(text).toContain(
      '{ "__resolveType": "experiment", "name": "valentine-banner" }',
    );
    expect(text).toContain(
      "`Assignments` from\n   `@decocms/blocks/experiments`",
    );
    expect(text).toContain("__test=valentine-banner=on|off");
    expect(text).toContain(
      "Do not create or edit files under\n  `.deco/blocks/`",
    );
    expect(text).not.toContain("data-ab-");
    expect(text).not.toContain("__ab");
  });

  it("sends any other site to its own split, and forbids the frozen SDK", () => {
    const text = buildInstruction(experiment, { blocksV8: false });
    expect(text).toContain("Assignment is the site's\nown split");
    expect(text).toContain("SDK (`/_ab/s.js`");
    expect(text).not.toContain("split-traffic");
  });
});
