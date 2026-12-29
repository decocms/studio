import { describe, expect, test } from "bun:test";
import { hostProject, hostProjectChanged } from "./use-app-bridge.ts";

describe("hostProject", () => {
  test("passes a coding session's draft and leaves the view out", () => {
    expect(
      hostProject({
        org: "acme",
        site: "store",
        draft: "dev-abc123",
        view: "editor",
      }),
    ).toEqual({ org: "acme", site: "store", draft: "dev-abc123" });
    expect(hostProject({ org: "acme", site: "store" })).toEqual({
      org: "acme",
      site: "store",
    });
  });
});

describe("hostProjectChanged", () => {
  test("a fresh object with the same values is no change", () => {
    expect(
      hostProjectChanged(
        { org: "acme", site: "store" },
        {
          org: "acme",
          site: "store",
        },
      ),
    ).toBe(false);
    expect(hostProjectChanged(undefined, undefined)).toBe(false);
  });

  test("a draft wired or dropped is a change", () => {
    expect(
      hostProjectChanged(
        { org: "acme", site: "store" },
        { org: "acme", site: "store", draft: "dev-abc123" },
      ),
    ).toBe(true);
    expect(
      hostProjectChanged(
        { org: "acme", site: "store", draft: "dev-abc123" },
        { org: "acme", site: "store" },
      ),
    ).toBe(true);
    expect(hostProjectChanged(undefined, { org: "acme" })).toBe(true);
  });
});
