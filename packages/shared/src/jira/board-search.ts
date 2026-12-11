/**
 * Searching Jira boards by what a person types.
 *
 * Shared by the settings picker and `JIRA_BOARDS_LIST`, so a board found in
 * one is found in the other. Jira's own `name` filter is not used: it matches
 * only the board's name, contiguous and accent-sensitive, while people search
 * by the project name the picker shows.
 */

function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

/**
 * Every whitespace-separated term of `search` appears in `text`, ignoring case
 * and accents. A blank search matches everything.
 */
export function matchesBoardSearch(text: string, search: string): boolean {
  const needle = fold(search).trim();
  if (!needle) return true;
  const haystack = fold(text);
  return needle.split(/\s+/).every((term) => haystack.includes(term));
}

/** The fields a board is searched by: project name, board name, key and id. */
export function boardSearchFields(board: {
  id: number;
  name: string;
  projectKey?: string;
  projectName?: string;
}): string {
  return [board.projectName, board.name, board.projectKey, `#${board.id}`]
    .filter(Boolean)
    .join(" ");
}
