/**
 * A stored Markdown file as a page, for a person who opens its link in a
 * browser. The file's own HTML shows as text, so the page holds only what
 * Markdown makes.
 */

/** Runs no script and has none of our origin: its images load without the reader's session. */
export const MARKDOWN_PAGE_CSP =
  "sandbox allow-downloads; default-src 'none'; img-src 'self' https: data:; style-src 'unsafe-inline'";

/**
 * Parsing blocks the server, and the cost of a hostile file grows with the
 * square of its size: 0.2 s for 64 KB on Bun 1.5. A longer file opens as text.
 */
export const MARKDOWN_PAGE_MAX_BYTES = 64 * 1024;

/** Not Markdown: left as is, it would show as a rule and a heading. */
const FRONTMATTER =
  /^---\r?\n(?=[\w-]+[ \t]*:)([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

const STYLE = `
:root { color-scheme: light dark; }
body { max-width: 44rem; margin: 0 auto; padding: 2rem 1.25rem 4rem; font: 1rem/1.65 system-ui, sans-serif; overflow-wrap: break-word; }
h1, h2, h3, h4, h5, h6 { margin: 1.75em 0 .5em; line-height: 1.3; }
h1 { font-size: 1.75rem; }
h2 { font-size: 1.35rem; }
h3 { font-size: 1.1rem; }
h4, h5, h6 { font-size: 1rem; }
body > :first-child { margin-top: 0; }
li { margin: .25em 0; }
.task-list-item { list-style: none; margin-left: -1.4em; }
.task-list-item > input { margin: 0 .5em 0 0; }
img { max-width: 100%; height: auto; }
table { display: block; overflow-x: auto; border-collapse: collapse; margin: 1.25em 0; }
th, td { padding: .45em .75em; border: 1px solid rgb(128 128 128 / .35); vertical-align: top; }
pre { overflow-x: auto; padding: .9em 1em; border-radius: .5em; background: rgb(128 128 128 / .13); }
code { font: .875em ui-monospace, monospace; }
:not(pre) > code { padding: .1em .3em; border-radius: .25em; background: rgb(128 128 128 / .18); }
blockquote { margin: 1.25em 0; padding-left: 1em; border-left: 3px solid rgb(128 128 128 / .4); }
hr { margin: 2em 0; border: 0; border-top: 1px solid rgb(128 128 128 / .35); }
`;

export function markdownPage(markdown: string, path: string): string {
  const body = Bun.markdown.html(
    markdown.replace(FRONTMATTER, "~~~yaml\n$1\n~~~\n"),
    {
      autolinks: true,
      headings: { ids: true },
      noHtmlBlocks: true,
      noHtmlSpans: true,
    },
  );
  const heading = /^#[ \t]+(.+)$/m.exec(markdown)?.[1];
  const title = heading?.replace(/[*_`]/g, "") ?? path.split("/").pop() ?? "";
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${Bun.escapeHTML(title)}</title>
<style>${STYLE}</style>
${body}`;
}
