import { describe, expect, test } from "bun:test";
import { projectAppContext, projectToolArgs } from "./project-app-context.ts";

const schema = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
});

describe("projectToolArgs", () => {
  test("sends org and site when the tool declares them", () => {
    expect(
      projectToolArgs(schema({ org: {}, site: {} }), {
        org: "acme",
        site: "store",
      }),
    ).toEqual({ org: "acme", site: "store" });
  });

  test("sends only what the schema declares", () => {
    expect(
      projectToolArgs(schema({ site: {} }), { org: "acme", site: "store" }),
    ).toEqual({ site: "store" });
    expect(
      projectToolArgs(schema({ path: {} }), { org: "acme", site: "store" }),
    ).toEqual({});
  });

  test("omits site when the project has none", () => {
    expect(
      projectToolArgs(schema({ org: {}, site: {} }), { org: "acme" }),
    ).toEqual({ org: "acme" });
  });

  test("sends nothing without declared properties", () => {
    expect(projectToolArgs(undefined, { org: "acme", site: "s" })).toEqual({});
    expect(projectToolArgs({ type: "object" }, { org: "acme" })).toEqual({});
    expect(projectToolArgs({ properties: ["org"] }, { org: "acme" })).toEqual(
      {},
    );
  });
});

describe("projectAppContext", () => {
  test("is nothing with editor v8 off", () => {
    expect(projectAppContext(false, "acme", "store")).toBeUndefined();
  });

  test("carries org, and site only when the project names one", () => {
    expect(projectAppContext(true, "acme", "store")).toEqual({
      org: "acme",
      site: "store",
    });
    expect(projectAppContext(true, "acme", null)).toEqual({ org: "acme" });
    expect(projectAppContext(true, "acme", "")).toEqual({ org: "acme" });
  });

  test("carries the sidebar's view only with editor v8", () => {
    expect(
      projectAppContext(false, "acme", "store", "calendar"),
    ).toBeUndefined();
    expect(projectAppContext(true, "acme", "store", "calendar")).toEqual({
      org: "acme",
      site: "store",
      view: "calendar",
    });
    expect(projectAppContext(true, "acme", null, "")).toEqual({ org: "acme" });
  });

  test("carries a coding session's draft only when it is wired", () => {
    expect(
      projectAppContext(true, "acme", "store", undefined, "dev-abc123"),
    ).toEqual({ org: "acme", site: "store", draft: "dev-abc123" });
    expect(projectAppContext(true, "acme", "store", undefined)).toEqual({
      org: "acme",
      site: "store",
    });
    expect(projectAppContext(true, "acme", "store", undefined, "")).toEqual({
      org: "acme",
      site: "store",
    });
    expect(
      projectAppContext(false, "acme", "store", undefined, "dev-abc123"),
    ).toBeUndefined();
  });
});
