import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { USER_HTML_CSP, downloadsOnly, fsByteResponse } from "./fs-bytes";

const BYTES = new TextEncoder().encode("<svg><script>alert(1)</script></svg>");

async function headersFor(
  path: string,
  opts?: { downloadOnly?: boolean },
): Promise<Headers> {
  const app = new Hono();
  app.get("/", (c) => fsByteResponse(c, BYTES, path, false, opts));
  return (await app.request("/")).headers;
}

describe("downloadsOnly", () => {
  it("holds a scriptable file a task editor attached to download", () => {
    expect(downloadsOnly("uploads", "editor-files/report.html")).toBe(true);
    expect(downloadsOnly("uploads", "editor-files/feed.xml")).toBe(true);
    expect(downloadsOnly("uploads", "editor-images/logo.svg")).toBe(true);
    // Mislabelled as an image by whoever uploaded it; the extension decides.
    expect(downloadsOnly("uploads", "editor-images/shot.html")).toBe(true);
  });

  it("holds an archive, or a file of no type it knows, to download", () => {
    for (const path of [
      "editor-files/report.zip",
      "editor-files/installer.exe",
      "editor-files/notes",
    ]) {
      expect(downloadsOnly("uploads", path)).toBe(true);
    }
  });

  it("lets raster images and PDFs open in a tab", () => {
    for (const path of [
      "editor-images/shot.png",
      "editor-images/photo.jpeg",
      "editor-images/photo.avif",
      "editor-files/spec.pdf",
    ]) {
      expect(downloadsOnly("uploads", path)).toBe(false);
    }
  });

  it("judges the path the read serves, not the one in the URL", () => {
    expect(downloadsOnly("uploads", "./editor-files/report.html")).toBe(true);
    expect(
      downloadsOnly("uploads", "editor-images/../editor-files/report.html"),
    ).toBe(true);
    expect(downloadsOnly("uploads", "%65ditor-files/report.html")).toBe(true);
  });

  it("leaves files outside the editors' folders to the general policy", () => {
    expect(downloadsOnly("uploads", "decks/q3.html")).toBe(false);
    expect(downloadsOnly("home", "editor-files/report.html")).toBe(false);
  });
});

describe("fsByteResponse", () => {
  it("serves a download-only file as an inert attachment, named by the chip", async () => {
    const headers = await headersFor("editor-files/report.html", {
      downloadOnly: true,
    });
    expect(headers.get("content-disposition")).toBe("attachment");
    expect(headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    );
  });

  it("sandboxes an SVG or XML opened as a page, wherever it lives", async () => {
    for (const path of ["brand/logo.svg", "exports/feed.xml"]) {
      const csp = (await headersFor(path)).get("content-security-policy");
      expect(csp).toStartWith("sandbox;");
      expect(csp).not.toContain("allow-scripts");
    }
  });

  it("runs an HTML preview's scripts in an opaque origin", async () => {
    const html = await headersFor("decks/q3.html");
    expect(html.get("content-security-policy")).toBe(USER_HTML_CSP);
    expect(USER_HTML_CSP).toStartWith("sandbox ");
    expect(USER_HTML_CSP).toContain("allow-scripts");
    expect(USER_HTML_CSP).not.toContain("allow-same-origin");
    expect(html.get("x-content-type-options")).toBe("nosniff");
  });

  it("leaves plain images as they were", async () => {
    const png = await headersFor("editor-images/shot.png");
    expect(png.get("content-security-policy")).toBeNull();
    expect(png.get("content-disposition")).toBeNull();
  });

  describe("a Markdown file", () => {
    const TEXT = "# Plan\n\nFirst step.\n";
    const PERSON: Record<string, string>[] = [
      { "sec-fetch-dest": "document" },
      // A browser that sends no Sec-Fetch-Dest.
      { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
    ];
    const CODE: Record<string, string>[] = [
      {},
      // A fetch, whatever it accepts.
      { "sec-fetch-dest": "empty", accept: "text/html" },
      { accept: "text/markdown, text/html, */*" },
    ];

    function open(
      headers: Record<string, string>,
      { url = "/", text = TEXT, downloadOnly = false } = {},
    ) {
      const app = new Hono();
      app.get("/", (c) =>
        fsByteResponse(
          c,
          new TextEncoder().encode(text),
          "docs/plan.md",
          true,
          { downloadOnly },
        ),
      );
      return app.request(url, { headers });
    }

    it("opens as a page that runs no script, outside our origin", async () => {
      for (const headers of PERSON) {
        const res = await open(headers);
        expect(res.headers.get("content-type")).toBe(
          "text/html; charset=utf-8",
        );
        const csp = res.headers.get("content-security-policy");
        expect(csp).toStartWith("sandbox allow-downloads; default-src 'none'");
        expect(csp).not.toMatch(/allow-scripts|allow-same-origin|script-src/);
        expect(await res.text()).toContain("<p>First step.</p>");
      }
    });

    it("stays its own text for our app and an agent", async () => {
      for (const headers of CODE) {
        const res = await open(headers);
        expect(res.headers.get("content-type")).toBe("text/markdown");
        expect(await res.text()).toBe(TEXT);
      }
    });

    it("downloads as its own text, with the headers of a person's browser", async () => {
      for (const how of [{ url: "/?download=1" }, { downloadOnly: true }]) {
        const res = await open(PERSON[0]!, how);
        expect(res.headers.get("content-disposition")).toBe("attachment");
        expect(res.headers.get("content-type")).toBe("text/markdown");
        expect(await res.text()).toBe(TEXT);
      }
    });

    it("opens as text past the size a page may have", async () => {
      const text = "a".repeat(64 * 1024);
      const type = async (t: string) =>
        (await open(PERSON[0]!, { text: t })).headers.get("content-type");
      expect(await type(text)).toBe("text/html; charset=utf-8");
      expect(await type(`${text}a`)).toBe("text/markdown");
    });

    it("tells a cache the two answers apart", async () => {
      for (const headers of [...PERSON, ...CODE]) {
        const res = await open(headers);
        expect(res.headers.get("vary")).toBe("Accept, Sec-Fetch-Dest");
      }
    });
  });
});
