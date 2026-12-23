/** Prepares a daily brief, HTML an agent wrote, to be read as part of the
 *  page: no scripts, the app's theme instead of the computer's, full height. */

/** The colors the brief's stylesheet names, and the app token each one takes.
 *  A brief that doesn't use these names keeps its own colors. */
const BRIEF_TOKENS: Record<string, string> = {
  "--paper": "--card",
  "--ink": "--foreground",
  "--accent": "--foreground",
  "--mut": "--muted-foreground",
  "--line": "--border",
  "--soft": "--muted",
  "--sans": "--font-sans",
};

// Only inline styles, pictures and the app's own font load. This is also what
// blocks scripts, next to the frame's sandbox.
const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; font-src 'self'";

/** The frame is as tall as its content, and the page owns the margins.
 *  Figures keep their currency sign on the same line; a long address breaks
 *  instead of widening its card, except in tables, which scroll. */
const FLUSH_CSS = `
html, body { height: auto !important; min-height: 0 !important; margin: 0 !important; overflow: hidden !important; }
body > :only-child { max-width: none !important; margin: 0 !important; padding: 0 !important; }
body { overflow-wrap: anywhere; }
table { overflow-wrap: normal; }
td.n { white-space: nowrap; }
body > :only-child > h2:first-child { margin-top: 0 !important; }
body > :only-child > :last-child { margin-bottom: 0 !important; }
.tile .v { white-space: nowrap; font-size: 20px; }
`;

/** Answers the stylesheet's color-scheme queries with the app's theme. */
export function pinColorScheme(css: string, dark: boolean): string {
  return css.replace(
    /\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi,
    (_, scheme: string) =>
      (scheme.toLowerCase() === "dark") === dark
        ? "(min-width: 0px)"
        : "(max-width: 0px)",
  );
}

/** `lead` is what comes before the brief's first section, `rest` is from
 *  there on. */
export type BriefPart = "lead" | "rest";

/** Leaves only one part in the document. A brief without sections is all
 *  lead. False when nothing is left. */
function keepPart(doc: Document, part: BriefPart): boolean {
  const blocks = (parent: Element) =>
    [...parent.children].filter((el) => el.tagName !== "STYLE");
  const [only, ...others] = blocks(doc.body);
  const content = blocks(only && others.length === 0 ? only : doc.body);
  const at = content.findIndex(
    (el, i) => i > 0 && (el.matches("h2") || el.querySelector("h2") !== null),
  );
  const split = at === -1 ? content.length : at;
  const drop = part === "lead" ? content.slice(split) : content.slice(0, split);
  for (const el of drop) el.remove();
  return drop.length < content.length || part === "lead";
}

/** Null when the brief has nothing in that part. */
export function briefDocument(
  html: string,
  { dark, fontUrl, part }: { dark: boolean; fontUrl: string; part: BriefPart },
): string | null {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const el of doc.querySelectorAll(
    "script, meta[http-equiv], base, link",
  )) {
    el.remove();
  }
  if (!keepPart(doc, part)) return null;
  for (const link of doc.querySelectorAll("a, area")) {
    const href = link.getAttribute("href") ?? "";
    // A link opens outside the sandbox, so only web addresses may.
    if (!/^https?:\/\//i.test(href)) link.removeAttribute("href");
    link.removeAttribute("xlink:href");
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
  }
  for (const style of doc.querySelectorAll("style")) {
    style.textContent = pinColorScheme(style.textContent ?? "", dark);
  }
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", CSP);
  doc.head.prepend(csp);
  const flush = doc.createElement("style");
  flush.textContent = `@font-face { font-family: "Inter var"; font-weight: 100 900; src: url("${fontUrl}") format("woff2"); }${FLUSH_CSS}`;
  doc.head.append(flush);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

/** Colors the loaded brief with the app's tokens and keeps the frame as tall
 *  as it. Returns the cleanup. */
export function fitBrief(frame: HTMLIFrameElement): () => void {
  const root = frame.contentDocument?.documentElement;
  if (!root) return () => {};
  const app = getComputedStyle(document.documentElement);
  for (const [name, token] of Object.entries(BRIEF_TOKENS)) {
    root.style.setProperty(name, app.getPropertyValue(token));
  }
  root.style.setProperty("--bg", "transparent");
  const fit = () => {
    frame.style.height = `${root.offsetHeight}px`;
  };
  fit();
  const observer = new ResizeObserver(fit);
  observer.observe(root);
  return () => observer.disconnect();
}
