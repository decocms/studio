import type { PageEntry } from "@/components/sections-editor/page-list";
import type { GlobalSectionEntry } from "@/components/sections-editor/page-list";
import type { SavedRunnableEntry } from "@/components/sandbox/content/runnable-catalog";

/**
 * Relevance score for a page-picker hit against a lowercased query `q`.
 * Higher is better; `0` means no match. Ranks closer/more-specific matches
 * first so `/masculino` beats `/joias/colares/masculino` for the query
 * "masculino", instead of falling back to alphabetical order by title.
 */
export function pageMatchScore(name: string, path: string, q: string): number {
  const n = name.toLowerCase();
  const p = path.toLowerCase();
  const segments = p.split("/").filter(Boolean);
  const textScore = (text: string): number => {
    if (text === q) return 100;
    const idx = text.indexOf(q);
    if (idx === -1) return 0;
    let s = 40;
    if (idx === 0)
      s += 30; // starts with the query
    else if (/[\s/-]/.test(text[idx - 1] ?? "")) s += 20; // segment boundary
    s += Math.round((q.length / text.length) * 20); // query covers more = closer
    return s;
  };
  let score = Math.max(textScore(n), textScore(p));
  if (segments.at(-1) === q)
    score = Math.max(score, 95); // query is the path's leaf segment
  else if (segments.includes(q)) score = Math.max(score, 90); // whole segment
  return score;
}

export interface PagePickerEntries {
  pages: PageEntry[];
  routes: string[];
  globalSections: GlobalSectionEntry[];
  globalLoaders: SavedRunnableEntry[];
}

/** The page picker's entries matching `search`; all of them when it is empty. */
export function filterPagePickerEntries(
  entries: PagePickerEntries,
  search: string,
): PagePickerEntries {
  if (!search) return entries;
  const q = search.toLowerCase();
  return {
    // Stable sort keeps `pages`' alpha order as tie-break; shorter path wins.
    pages: entries.pages
      .map((page) => ({
        page,
        score: pageMatchScore(page.name, page.path, q),
      }))
      .filter(({ score }) => score > 0)
      .sort(
        (a, b) => b.score - a.score || a.page.path.length - b.page.path.length,
      )
      .map(({ page }) => page),
    routes: entries.routes.filter((route) => route.toLowerCase().includes(q)),
    globalSections: entries.globalSections.filter(
      (section) =>
        section.name.toLowerCase().includes(q) ||
        section.key.toLowerCase().includes(q) ||
        section.resolveType.toLowerCase().includes(q),
    ),
    globalLoaders: entries.globalLoaders.filter(
      (loader) =>
        loader.title.toLowerCase().includes(q) ||
        loader.key.toLowerCase().includes(q) ||
        loader.resolveType.toLowerCase().includes(q),
    ),
  };
}

/**
 * Rows each group of the picker renders at most. The list's rows (cmdk
 * items) each search the whole list when they leave it, so narrowing
 * thousands of rendered rows to a few blocked typing for a second; past
 * this many, the search narrows the list instead of scrolling it.
 */
export const PAGE_PICKER_GROUP_LIMIT = 100;

/**
 * At most `limit` entries of each group, keeping the entry the preview shows
 * (`current`, as `kind:key`) even past the limit; `hidden` counts the rest.
 */
export function limitPagePickerEntries(
  entries: PagePickerEntries,
  limit: number,
  current?: string,
): { shown: PagePickerEntries; hidden: number } {
  let hidden = 0;
  const take = <T>(items: T[], valueOf: (item: T) => string): T[] => {
    if (items.length <= limit) return items;
    const kept = items.slice(0, limit);
    const pinned = items.find(
      (item, index) => index >= limit && valueOf(item) === current,
    );
    if (pinned) kept.push(pinned);
    hidden += items.length - kept.length;
    return kept;
  };
  return {
    shown: {
      pages: take(entries.pages, (page) => `page:${page.key}`),
      routes: take(entries.routes, (route) => `route:${route}`),
      globalSections: take(
        entries.globalSections,
        (section) => `section:${section.key}`,
      ),
      globalLoaders: take(
        entries.globalLoaders,
        (loader) => `loader:${loader.key}`,
      ),
    },
    hidden,
  };
}
