import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { downloadFiles } from "./app-links.ts";

describe("downloadFiles", () => {
  const original = (globalThis as { window?: unknown }).window;
  let opened: Array<
    [string | undefined, string | undefined, string | undefined]
  >;

  beforeEach(() => {
    opened = [];
    (globalThis as { window?: unknown }).window = {
      open: (url?: string, target?: string, features?: string) => {
        opened.push([url, target, features]);
        return null;
      },
    };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = original;
  });

  it("opens an http(s) link without handing the page to the new window", () => {
    downloadFiles([
      { type: "resource_link", uri: "https://files.example/report.pdf" },
      { type: "resource_link", uri: "http://files.example/report.csv" },
    ]);
    expect(opened).toEqual([
      ["https://files.example/report.pdf", "_blank", "noopener,noreferrer"],
      ["http://files.example/report.csv", "_blank", "noopener,noreferrer"],
    ]);
  });

  it("does not open links with any other scheme or that are not URLs", () => {
    downloadFiles([
      { type: "resource_link", uri: "javascript:alert(document.domain)" },
      { type: "resource_link", uri: " JavaScript:alert(1)" },
      {
        type: "resource_link",
        uri: "data:text/html,<script>alert(1)</script>",
      },
      { type: "resource_link", uri: "blob:https://studio.example/abc" },
      { type: "resource_link", uri: "file:///etc/passwd" },
      { type: "resource_link", uri: "/relative/path" },
      { type: "resource_link", uri: "" },
    ]);
    expect(opened).toEqual([]);
  });
});
