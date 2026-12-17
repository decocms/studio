import { setupComponentTest } from "../../../test/setup"; // happy-dom (DOMParser)
setupComponentTest();
import { describe, expect, test } from "bun:test";
import {
  briefDocument,
  type BriefPart,
  pinColorScheme,
} from "./brief-document";

const render = (body: string, dark = false, part: BriefPart = "lead") =>
  briefDocument(`<html><head></head><body>${body}</body></html>`, {
    dark,
    fontUrl: "https://app.example/inter.woff2",
    part,
  });
const parse = (body: string, dark = false, part: BriefPart = "lead") =>
  new DOMParser().parseFromString(render(body, dark, part) ?? "", "text/html");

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

  test("splits before the first section", () => {
    const body =
      "<main><header>Title</header><p>Lede</p><h2>Look at</h2><p>One</p><h2>Sales</h2></main>";
    const text = (part: BriefPart) =>
      parse(body, false, part).body.textContent?.trim();
    expect(text("lead")).toBe("TitleLede");
    expect(text("rest")).toBe("Look atOneSales");
  });

  test("splits sections that carry their own heading, without a wrapper", () => {
    const body =
      "<style>p{}</style><header><h2>Title</h2></header><section><h2>Sales</h2></section>";
    expect(parse(body).querySelector("header")).not.toBeNull();
    expect(parse(body).querySelector("section")).toBeNull();
    const rest = parse(body, false, "rest");
    expect(rest.querySelector("header")).toBeNull();
    expect(rest.querySelector("section")).not.toBeNull();
    expect(rest.body.querySelector("style")).not.toBeNull();
  });

  test("a brief without sections is all lead", () => {
    expect(parse("<p>Text</p>").body.textContent).toBe("Text");
    expect(render("<p>Text</p>", false, "rest")).toBeNull();
  });

  test("pins the stylesheet to the theme", () => {
    const style = "<style>@media (prefers-color-scheme: dark) { a {} }</style>";
    expect(parse(style, true).documentElement.outerHTML).toContain(
      "(min-width: 0px)",
    );
  });
});
