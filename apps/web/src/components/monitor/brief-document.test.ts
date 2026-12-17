import { setupComponentTest } from "../../../test/setup"; // happy-dom (DOMParser)
setupComponentTest();
import { describe, expect, test } from "bun:test";
import { briefDocument, pinColorScheme } from "./brief-document";

const parse = (body: string, dark = false) =>
  new DOMParser().parseFromString(
    briefDocument(`<html><head></head><body>${body}</body></html>`, {
      dark,
      fontUrl: "https://app.example/inter.woff2",
    }),
    "text/html",
  );

describe("pinColorScheme", () => {
  const css =
    "@media (prefers-color-scheme: dark) { a {} } @media screen and (prefers-color-scheme:light) { b {} }";

  test("the app's theme decides, not the computer's", () => {
    expect(pinColorScheme(css, true)).toBe(
      "@media (min-width: 0px) { a {} } @media screen and (max-width: 0px) { b {} }",
    );
    expect(pinColorScheme(css, false)).toBe(
      "@media (max-width: 0px) { a {} } @media screen and (min-width: 0px) { b {} }",
    );
  });
});

describe("briefDocument", () => {
  test("drops scripts, redirects and outside stylesheets", () => {
    const doc = parse(
      '<script>1</script><meta http-equiv="refresh" content="0"><link rel="stylesheet" href="https://x.example/a.css"><p>Text</p>',
    );
    expect(doc.querySelectorAll("script, link")).toHaveLength(0);
    expect(doc.querySelectorAll("meta[http-equiv]")).toHaveLength(1);
    expect(doc.querySelector("p")?.textContent).toBe("Text");
  });

  test("only web links keep their address, and open in a new tab", () => {
    const [web, script, relative] = parse(
      '<a href="https://x.example/">1</a><a href=" javascript:alert(1)">2</a><a href="/settings">3</a>',
    ).querySelectorAll("a");
    expect(web?.getAttribute("href")).toBe("https://x.example/");
    expect(web?.getAttribute("target")).toBe("_blank");
    expect(web?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(script?.hasAttribute("href")).toBe(false);
    expect(relative?.hasAttribute("href")).toBe(false);
  });

  test("pins the stylesheet to the theme", () => {
    const style = "<style>@media (prefers-color-scheme: dark) { a {} }</style>";
    expect(parse(style, true).documentElement.outerHTML).toContain(
      "(min-width: 0px)",
    );
  });
});
