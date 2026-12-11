import { describe, expect, it } from "bun:test";
import { parsePermissionRequestHref } from "./parse-href.ts";

const expected = { org: "org_example", id: "prq_example" };

describe("parsePermissionRequestHref", () => {
  it("accepts an absolute URL on any host", () => {
    expect(
      parsePermissionRequestHref(
        "https://studio.example.com/permission-request/org_example/prq_example",
      ),
    ).toEqual(expected);
    expect(
      parsePermissionRequestHref(
        "http://localhost:4000/permission-request/org_example/prq_example",
      ),
    ).toEqual(expected);
  });

  it("accepts a relative path", () => {
    expect(
      parsePermissionRequestHref("/permission-request/org_example/prq_example"),
    ).toEqual(expected);
  });

  it("tolerates a trailing slash, query string and hash", () => {
    for (const href of [
      "/permission-request/org_example/prq_example/",
      "/permission-request/org_example/prq_example?from=chat",
      "/permission-request/org_example/prq_example#details",
      "/permission-request/org_example/prq_example/?a=1#b",
      "https://studio.example.com/permission-request/org_example/prq_example/?a=1#b",
    ]) {
      expect(parsePermissionRequestHref(href)).toEqual(expected);
    }
  });

  it("decodes percent-encoded segments", () => {
    expect(
      parsePermissionRequestHref(
        "/permission-request/org%5Fexample/prq%5Fexample",
      ),
    ).toEqual(expected);
  });

  it("rejects other paths", () => {
    for (const href of [
      "/permission-requests/org_example/prq_example",
      "/permission-request/org_example",
      "/permission-request/org_example/prq_example/extra",
      "/org_example/permission-request/prq_example",
      "/settings/permission-requests",
      "https://studio.example.com/",
      "permission-request/org_example/prq_example",
      "//evil.example.com/permission-request/org_example/prq_example",
      "mailto:user@example.com",
      "javascript:alert(1)//permission-request/org_example/prq_example",
      "",
    ]) {
      expect(parsePermissionRequestHref(href)).toBeNull();
    }
  });

  it("rejects malformed ids and orgs", () => {
    for (const href of [
      "/permission-request/org_example/example",
      "/permission-request/org_example/prq_",
      "/permission-request/org_example/conn_example",
      "/permission-request/org_example/prq_ex%20ample",
      "/permission-request/org_example/prq_%E0%A4%A",
      `/permission-request/org_example/prq_${"a".repeat(97)}`,
      "/permission-request/org%2Fexample/prq_example",
      "/permission-request/org example/prq_example",
    ]) {
      expect(parsePermissionRequestHref(href)).toBeNull();
    }
  });
});
