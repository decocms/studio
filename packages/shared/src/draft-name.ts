/**
 * Next auto name for an unnamed draft: one above the highest existing
 * "`{base}` N" (e.g. "Rascunho 3" → "Rascunho 4"), starting at "`{base}` 1".
 * Renamed drafts don't count.
 */
export function nextDraftName(names: readonly string[], base: string): string {
  const prefix = `${base} `;
  const max = names.reduce((highest, name) => {
    if (!name.startsWith(prefix)) return highest;
    const n = Number(name.slice(prefix.length));
    return Number.isInteger(n) && n > highest ? n : highest;
  }, 0);
  return `${base} ${max + 1}`;
}
