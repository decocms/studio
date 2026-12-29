import { describe, expect, test } from "bun:test";
import { sameOriginPath } from "@/lib/same-origin-path";

describe("sameOriginPath", () => {
  test.each([
    "/",
    "/org/home",
    "/connect-app/acme/conn_1?claim=x&takeover=true",
    "/org/library?path=home%2Fa//b#part",
    "/org/page?next=https://example.com",
  ])("keeps %p", (path) => {
    expect(sameOriginPath(path)).toBe(path);
  });

  test.each([
    "//example.com",
    "/\\example.com",
    "/\t/example.com",
    "/\n/example.com",
    "/\r\\example.com",
    "https://example.com",
    "javascript:alert(1)",
    "org/home",
    "//",
    "",
    null,
    undefined,
  ])("goes home instead of %p", (path) => {
    expect(sameOriginPath(path)).toBe("/");
  });
});
