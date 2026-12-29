/**
 * Who holds, in Studio, each slug of a proposed Deco Analytics slug map
 * (decocms/analytics, `ops/load-slugs.mjs`). A map line gives the slug's
 * organization the visits stored under an older id, for good, so a person
 * confirms every owner before the map is loaded. A matching name proves
 * nothing. Read only: it prints, and writes nothing.
 *
 *   DATABASE_URL=... bun run --cwd apps/api scripts/check-analytics-slug-owners.ts <slug-map.csv>
 *
 * The file is the map's own: `slug,site_id` per line, `#` starts a comment,
 * and `-,site_id` (an id with no known owner) is skipped. Each slug prints
 * with what to check:
 *
 *   OWNER NOT PROVEN  claimed with a project or by a backfill (any source but
 *                     deco-import and manual): nobody checked that the
 *                     organization owns the older site.
 *   NOT IN STUDIO     no row: anybody may still claim it.
 *   NO ORGANIZATION   its organization was deleted, or it is reserved.
 *   NOT LINKED        no project: it gets no key.
 *   REFUSED NAME      looks like an older id, so it never gets a key.
 *   confirm           none of those. Still compare the organization and
 *                     `created_at` with the older site's: a name can be
 *                     deleted and taken again on deco.cx.
 *
 * It also lists every slug in Studio with a refused name (what to do about
 * one: migrations/333-org-sites-used-slug-guard.ts). The output names
 * customers: keep it out of git, issues and pull requests.
 */

import { readFileSync } from "node:fs";
import pg from "pg";
import { looksLikeOldId, PROVEN_SOURCES } from "../src/analytics/site-id";

export function slugsOfMap(csv: string): string[] {
  const slugs = csv.split("\n").flatMap((raw, i) => {
    const text = raw.replace(/#.*/, "").trim();
    if (!text) return [];
    const cells = text.split(",").map((cell) => cell.trim());
    if (cells.length !== 2 || !cells[0] || !cells[1]) {
      throw new Error(`line ${i + 1}: expected "slug,site_id"`);
    }
    return cells[0] === "-" ? [] : [cells[0]];
  });
  return [...new Set(slugs)];
}

interface Row {
  slug: string;
  source: string | null;
  created_at: Date | null;
  linked_at: Date | null;
  organization_id: string | null;
  organization: string | null;
  project_id: string | null;
  project: string | null;
}

function toCheck(row: Row): string {
  if (row.source === null) return "NOT IN STUDIO";
  const flags = [
    !PROVEN_SOURCES.has(row.source) && "OWNER NOT PROVEN",
    !row.organization_id && "NO ORGANIZATION",
    !row.project_id && "NOT LINKED",
    looksLikeOldId(row.slug) && "REFUSED NAME",
  ].filter(Boolean);
  return flags.join(", ") || "confirm";
}

export async function readSlugOwners(client: pg.ClientBase, slugs: string[]) {
  await client.query("BEGIN READ ONLY");
  try {
    const { rows } = await client.query<Row>(
      `SELECT m.slug, s.source, s.created_at, s.linked_at,
              s.organization_id, o.name AS organization,
              s.project_id, c.title AS project
         FROM unnest($1::text[]) WITH ORDINALITY AS m(slug, n)
         LEFT JOIN org_sites s ON s.slug = m.slug
         LEFT JOIN organization o ON o.id = s.organization_id
         LEFT JOIN connections c ON c.id = s.project_id
        ORDER BY m.n`,
      [slugs],
    );
    const all = await client.query<{ slug: string }>(
      "SELECT slug FROM org_sites ORDER BY slug",
    );
    return {
      owners: rows.map((row) => ({ check: toCheck(row), ...row })),
      refusedNames: all.rows.map((r) => r.slug).filter(looksLikeOldId),
    };
  } finally {
    await client.query("ROLLBACK");
  }
}

async function main() {
  const file = process.argv[2];
  const connectionString = process.env.DATABASE_URL;
  if (!file || !connectionString) {
    throw new Error(
      "usage: DATABASE_URL=... bun run scripts/check-analytics-slug-owners.ts <slug-map.csv>",
    );
  }
  const slugs = slugsOfMap(readFileSync(file, "utf8"));
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const { owners, refusedNames } = await readSlugOwners(client, slugs);
    console.table(owners);
    const open = owners.filter((o) => o.check !== "confirm").length;
    console.log(`${owners.length} slug(s) in the map, ${open} flagged.`);
    console.log(
      `${refusedNames.length} slug(s) in Studio have a refused name${refusedNames.length ? `: ${refusedNames.join(", ")}` : "."}`,
    );
  } finally {
    await client.end();
  }
}

if (import.meta.main) await main();
