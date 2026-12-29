/**
 * Who holds, in Studio, each slug of a proposed Deco Analytics slug map
 * (decocms/analytics, `ops/load-slugs.mjs`), and a way to reserve the slugs
 * nobody holds. A map line gives the slug's organization the visits stored
 * under an older id, for good, so a person confirms every owner before the map
 * is loaded, and no slug in it may still be free to claim. A matching name
 * proves nothing.
 *
 *   DATABASE_URL=... bun run --cwd apps/api scripts/check-analytics-slug-owners.ts <slug-map.csv>
 *   ... <slug-map.csv> --reserve            # prints what it would reserve
 *   ... <slug-map.csv> --reserve --apply    # reserves it
 *
 * Only `--reserve --apply` writes. The order: reserve, check, load the map,
 * check again, then turn on DECO_ANALYTICS_KEY_PAIRS_ENABLED.
 *
 * The file is the map's own: `slug,site_id` per line, `#` starts a comment,
 * and `-,site_id` (an id with no known owner) is skipped. It exits 1 while any
 * slug prints one of these:
 *
 *   NOT IN STUDIO     no row: anybody may still claim it. Reserve it.
 *   OWNER NOT PROVEN  claimed with a project or by a backfill (any source but
 *                     deco-import and manual): nobody checked that the
 *                     organization owns the older site.
 *   NOT A SLUG        Studio can't have a site by this name; a slug is
 *                     lowercase.
 *
 * These don't stop it:
 *
 *   RESERVED          no organization has it and none can claim it.
 *   NOT LINKED        no project: it gets no key.
 *   REFUSED NAME      looks like an older id, so it never gets a key.
 *   confirm           none of those. Still compare the organization and
 *                     `created_at` with the older site's: a name can be
 *                     deleted and taken again on deco.cx.
 *
 * `--reserve` adds a row with no organization for each slug NOT IN STUDIO, and
 * touches no other row, so running it again changes nothing. A project that
 * names a slug (`named_by`) doesn't stop it: anybody can write a project's
 * title or slug, so that proves nothing and would keep the name open. But if
 * that project does own the site, its experiments and analytics can't find it
 * while the slug is reserved. So look at the dry run first, and hand those over
 * right after.
 *
 * To hand a reserved slug to its owner, run HAND_OVER_SQL below with the slug
 * and the owner's project. It is final: from then on the slug can't move to
 * another organization. It changes one row, or none if the slug isn't reserved
 * or the project has another slug. The SQL doesn't create the site's asset
 * storage (the `managed` file config), which Studio adds when it claims or
 * links a slug. To get it, save the slug on the project if it has none there,
 * or run the deployment admin's `hosted/site-claims/backfill` (Blocks v8
 * projects only).
 *
 * It also lists every slug in Studio with a refused name (what to do about
 * one: migrations/333-guard-used-site-slugs.ts). The output names customers:
 * keep it out of git, issues and pull requests.
 */

import { readFileSync } from "node:fs";
import pg from "pg";
import {
  isValidSiteSlug,
  resolveAgentSiteSlug,
} from "@decocms/shared/site-slug";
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

const RESERVED_BY = "system:reserve-analytics-slugs";

/** The organization is the project's own, so the two can't disagree. */
export const HAND_OVER_SQL = `
UPDATE org_sites s
   SET organization_id = c.organization_id, project_id = c.id,
       source = 'manual', updated_at = now()
  FROM connections c
 WHERE s.slug = '<slug>' AND s.source = 'reserved' AND s.organization_id IS NULL
   AND c.id = '<project>' AND c.connection_type = 'VIRTUAL'
   AND NOT EXISTS (SELECT 1 FROM org_sites o WHERE o.project_id = c.id);`;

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

const BLOCKING = ["NOT IN STUDIO", "OWNER NOT PROVEN", "NOT A SLUG"] as const;

function toCheck(row: Row): string {
  if (!isValidSiteSlug(row.slug)) return "NOT A SLUG";
  if (row.source === null) return "NOT IN STUDIO";
  if (!row.organization_id) return "RESERVED";
  const flags = [
    !PROVEN_SOURCES.has(row.source) && "OWNER NOT PROVEN",
    !row.project_id && "NOT LINKED",
    looksLikeOldId(row.slug) && "REFUSED NAME",
  ].filter(Boolean);
  return flags.join(", ") || "confirm";
}

/** Whether the map must not be loaded, nor the switch turned on, yet. */
export const blocks = (owner: { check: string }) =>
  BLOCKING.some((flag) => owner.check.includes(flag));

/** Which organizations have a project that names each slug, linked or not. */
async function namesInProjects(client: pg.ClientBase) {
  const { rows } = await client.query<{
    organization_id: string;
    title: string;
    metadata: string | null;
  }>(
    `SELECT organization_id, title, metadata::text AS metadata
       FROM connections WHERE connection_type = 'VIRTUAL'`,
  );
  const names = new Map<string, Set<string>>();
  for (const row of rows) {
    let metadata: { siteSlug?: string | null } | null = null;
    try {
      metadata = JSON.parse(row.metadata ?? "null");
    } catch {
      // Unreadable metadata names nothing; the title still may.
    }
    const slug = resolveAgentSiteSlug({ title: row.title, metadata });
    if (!slug) continue;
    names.set(slug, (names.get(slug) ?? new Set()).add(row.organization_id));
  }
  return names;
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
    const names = await namesInProjects(client);
    return {
      owners: rows.map((row) => ({
        check: toCheck(row),
        ...row,
        named_by: [...(names.get(row.slug) ?? [])].sort().join(" "),
      })),
      refusedNames: all.rows.map((r) => r.slug).filter(looksLikeOldId),
    };
  } finally {
    await client.query("ROLLBACK");
  }
}

/** Reserves every slug with no row. `named`: the ones a project names. */
export async function reserveSlugs(
  client: pg.ClientBase,
  slugs: string[],
  apply: boolean,
): Promise<{ reserved: string[]; named: string[] }> {
  const { owners } = await readSlugOwners(client, slugs);
  const free = owners.filter((o) => o.check === "NOT IN STUDIO");
  const named = free.filter((o) => o.named_by).map((o) => o.slug);
  const toReserve = free.map((o) => o.slug).sort();
  if (!apply) return { reserved: toReserve, named };
  // One statement, so all or none; a claim made meanwhile keeps its row.
  const { rows } = await client.query<{ slug: string }>(
    `INSERT INTO org_sites (slug, organization_id, source, created_by, updated_by)
     SELECT slug, NULL, 'reserved', $2, $2 FROM unnest($1::text[]) AS m(slug)
     ON CONFLICT (slug) DO NOTHING
     RETURNING slug`,
    [toReserve, RESERVED_BY],
  );
  return { reserved: rows.map((r) => r.slug).sort(), named };
}

const USAGE =
  "usage: DATABASE_URL=... bun run scripts/check-analytics-slug-owners.ts <slug-map.csv> [--reserve [--apply]]";

export function parseArgs(args: string[]) {
  const flags = args.filter((a) => a.startsWith("--"));
  const files = args.filter((a) => !a.startsWith("--"));
  const reserve = flags.includes("--reserve");
  const apply = flags.includes("--apply");
  if (
    files.length !== 1 ||
    flags.some((f) => f !== "--reserve" && f !== "--apply") ||
    (apply && !reserve)
  ) {
    throw new Error(USAGE);
  }
  return { file: files[0]!, reserve, apply };
}

async function main() {
  const { file, reserve, apply } = parseArgs(process.argv.slice(2));
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error(USAGE);
  const slugs = slugsOfMap(readFileSync(file, "utf8"));
  if (slugs.length === 0) throw new Error(`${file} has no slug`);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    if (reserve) {
      const { reserved, named } = await reserveSlugs(client, slugs, apply);
      for (const slug of reserved) {
        console.log(`${apply ? "reserved" : "would reserve"}  ${slug}`);
      }
      for (const slug of named) {
        console.log(
          `a project names it (named_by): hand it over if that is the owner  ${slug}`,
        );
      }
      if (named.length > 0) console.log(HAND_OVER_SQL);
      console.log(
        `${reserved.length} slug(s) ${apply ? "reserved" : "to reserve. Dry run, nothing was written; add --apply"}.\n`,
      );
    }
    const { owners, refusedNames } = await readSlugOwners(client, slugs);
    console.table(owners);
    console.log(
      `${refusedNames.length} slug(s) in Studio have a refused name${refusedNames.length ? `: ${refusedNames.join(", ")}` : "."}`,
    );
    const open = owners.filter(blocks).length;
    if (open > 0) {
      console.error(
        `${open} of ${owners.length} slug(s) in the map are open. Don't load the map.`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `${owners.length} slug(s) in the map, none open. Confirm each owner by hand.`,
      );
    }
  } finally {
    await client.end();
  }
}

if (import.meta.main) await main();
