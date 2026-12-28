import { isBlocksV8Project } from "@decocms/shared/blocks-major";
import { BLOG_DRAFT_BRANCH_PREFIX } from "@decocms/shared/branch-name";
import { nextDraftName } from "@decocms/shared/draft-name";
import {
  defaultThreadRuntime,
  type ThreadRuntime,
  type VmcpRuntimeMetadata,
} from "@decocms/shared/thread/session-runtime";
import { type Kysely, type Selectable, sql } from "kysely";
import { z } from "zod";
import { escapeLikePattern } from "./threads";
import type {
  Database,
  ProjectDraft,
  ProjectDraftTable,
  UnlistedCmsDraft,
} from "./types";

/** Dot colors, given in turn. Green is left out: it marks production in the
 *  version switcher. */
const COLORS = ["orange", "violet", "blue", "pink", "amber", "teal"];
const colorAt = (count: number) => COLORS[count % COLORS.length]!;

/** The Blog's own drafts, or the site's: told apart by the branch prefix. */
export type DraftKind = "blog" | "site";

/** Where a page ended: content or code, `created_at` and branch. The time is
 *  text because a JS `Date` drops the microseconds, and with them the rows
 *  made in the same millisecond. */
const CursorSchema = z.tuple([z.boolean(), z.iso.datetime(), z.string()]);

function decodeCursor(cursor: string): z.infer<typeof CursorSchema> {
  try {
    return CursorSchema.parse(
      JSON.parse(Buffer.from(cursor, "base64url").toString()),
    );
  } catch {
    throw new Error("That cursor isn't one PROJECT_DRAFT_LIST returned.");
  }
}

/** Whether a draft's name, or its author's, contains `search`, whatever the
 *  case and the accents. Without a search, every draft does. */
const matchesSearch = (
  search: string | undefined,
  name: string,
  createdBy: string,
) => {
  if (!search) return sql<boolean>`true`;
  const plain = search.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const term = `%${escapeLikePattern(plain)}%`;
  const contains = (column: string) => sql`
    regexp_replace(normalize(${sql.ref(column)}, NFD), '[\\u0300-\\u036f]', '', 'g')
      ILIKE ${term}`;
  return sql<boolean>`(${contains(name)} OR EXISTS (
    SELECT 1 FROM "user" WHERE "user".id = ${sql.ref(createdBy)}
      AND ${contains("user.name")}))`;
};

const toDraft = (row: Selectable<ProjectDraftTable>): ProjectDraft => ({
  branch: row.branch,
  name: row.name,
  color: row.color,
  runtime: row.runtime,
  preview: row.preview,
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
});

/** A project's named drafts (migration 328). */
export class ProjectDraftStorage {
  constructor(private readonly db: Kysely<Database>) {}

  /** What the draft tools need to know of a project; null when the
   *  organization has no such project. Reads four keys, not the project. */
  async findProject(
    organizationId: string,
    projectId: string,
  ): Promise<{ defaultRuntime: ThreadRuntime; blocksV8: boolean } | null> {
    const row = await this.db
      .selectFrom("connections")
      .select(
        sql<VmcpRuntimeMetadata | null>`(
          SELECT jsonb_object_agg(key, value) FROM jsonb_each(metadata::jsonb)
          WHERE key IN
            ('previewServerUrl', 'productionUrl', 'fastPreview', 'blocksV8'))`.as(
          "metadata",
        ),
      )
      .where("id", "=", projectId)
      .where("organization_id", "=", organizationId)
      .where("connection_type", "=", "VIRTUAL")
      .executeTakeFirst();
    return row
      ? {
          defaultRuntime: defaultThreadRuntime(row.metadata),
          blocksV8: isBlocksV8Project(row.metadata),
        }
      : null;
  }

  /**
   * A page of drafts: content drafts, then code drafts (`sandbox`), the newest
   * first in each. `branches` looks those up instead, all in one page.
   */
  async list(
    projectId: string,
    opts: {
      defaultRuntime: ThreadRuntime;
      kind?: DraftKind;
      search?: string;
      branches?: string[];
      cursor?: string;
      limit: number;
    },
  ): Promise<{ drafts: ProjectDraft[]; nextCursor: string | null }> {
    const content = sql<boolean>`(coalesce(runtime, ${opts.defaultRuntime}) <> 'sandbox')`;
    let query = this.db
      .selectFrom("project_drafts")
      .selectAll()
      .select([
        content.as("content"),
        sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          "at",
        ),
      ])
      .where("project_id", "=", projectId)
      .where(
        matchesSearch(
          opts.search,
          "project_drafts.name",
          "project_drafts.created_by",
        ),
      )
      .orderBy("content", "desc")
      .orderBy("created_at", "desc")
      .orderBy("branch", "desc");
    if (opts.kind) {
      query = query.where(
        sql<boolean>`starts_with(branch, ${BLOG_DRAFT_BRANCH_PREFIX})`,
        "=",
        opts.kind === "blog",
      );
    }
    if (opts.branches) {
      query = query.where("branch", "in", opts.branches);
    } else {
      query = query.limit(opts.limit + 1);
      if (opts.cursor) {
        const [wasContent, at, branch] = decodeCursor(opts.cursor);
        query = query.where(
          sql<boolean>`(${content}, created_at, branch) < (${wasContent}, ${at}::timestamptz, ${branch})`,
        );
      }
    }
    const rows = await query.execute();
    const page = opts.branches ? rows : rows.slice(0, opts.limit);
    const last = page.at(-1);
    return {
      drafts: page.map(toDraft),
      nextCursor:
        last && rows.length > page.length
          ? Buffer.from(
              JSON.stringify([last.content, last.at, last.branch]),
            ).toString("base64url")
          : null,
    };
  }

  async get(projectId: string, branch: string): Promise<ProjectDraft | null> {
    const row = await this.db
      .selectFrom("project_drafts")
      .selectAll()
      .where("project_id", "=", projectId)
      .where("branch", "=", branch)
      .executeTakeFirst();
    return row ? toDraft(row) : null;
  }

  /**
   * The hosted CMS's drafts that no draft here names and Studio didn't make
   * (`deco push --draft`, a site token, an agent), newest first. Studio's own
   * are left out: removing a draft keeps its CMS draft, so they would bring
   * back every one someone removed.
   */
  async listUnlistedCmsDrafts(
    organizationId: string,
    projectId: string,
    {
      kind,
      search,
      branches,
    }: { kind?: DraftKind; search?: string; branches?: string[] },
  ): Promise<UnlistedCmsDraft[]> {
    const rows = await this.db
      .selectFrom("org_sites as site")
      .innerJoin("drafts as draft", "draft.site", "site.slug")
      .leftJoin("project_drafts as named", (join) =>
        join
          .onRef("named.project_id", "=", "site.project_id")
          .onRef("named.branch", "=", "draft.name"),
      )
      .selectAll("draft")
      .select(
        matchesSearch(search, "draft.name", "draft.created_by").as("matches"),
      )
      .where("site.project_id", "=", projectId)
      .where("site.organization_id", "=", organizationId)
      .where("draft.via", "!=", "studio")
      .where("named.branch", "is", null)
      .orderBy("draft.created_at", "desc")
      .orderBy("draft.name")
      .execute();
    // Filtered after the colors: one looked up or searched keeps its list color.
    return rows
      .map((row, index) => ({
        name: row.name,
        color: colorAt(index),
        via: row.via,
        createdBy: row.created_by,
        createdAt: row.created_at.toISOString(),
      }))
      .filter(
        ({ name }, index) =>
          rows[index]!.matches &&
          (!branches || branches.includes(name)) &&
          (!kind ||
            name.startsWith(BLOG_DRAFT_BRANCH_PREFIX) === (kind === "blog")),
      );
  }

  /**
   * Lists the branch as a draft; one that already is comes back as it is.
   * Named `name`, or the next number of `autoName`: "Draft" becomes "Draft N".
   * `preview` turns an existing draft into a pull request draft, which keeps
   * its name and color.
   */
  async add(
    projectId: string,
    draft: {
      branch: string;
      name?: string;
      autoName?: string;
      runtime?: ThreadRuntime;
      preview?: "pull-request";
      createdBy: string | null;
    },
  ): Promise<ProjectDraft> {
    const { branch, preview } = draft;
    return this.db.transaction().execute(async (trx) => {
      // One add at a time per project: the number and the color count the rest.
      await sql`select pg_advisory_xact_lock(hashtext(${`project-drafts:${projectId}`})::bigint)`.execute(
        trx,
      );
      const rows = await trx
        .selectFrom("project_drafts")
        .select("name")
        .where("project_id", "=", projectId)
        .execute();
      const names = rows.map((row) => row.name);
      const row = await trx
        .insertInto("project_drafts")
        .values({
          project_id: projectId,
          branch,
          name: draft.name ?? nextDraftName(names, draft.autoName ?? branch),
          color: colorAt(names.length),
          runtime: preview ? "cms" : (draft.runtime ?? null),
          preview: preview ?? null,
          created_by: draft.createdBy,
        })
        .onConflict((oc) =>
          oc.columns(["project_id", "branch"]).doUpdateSet(
            // `branch` changes nothing: it makes the row there come back.
            preview ? { runtime: "cms", preview } : { branch },
          ),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      return toDraft(row);
    });
  }

  /**
   * Renames a draft, or marks that it now holds code (`sandbox`), which never
   * goes back. A pull request draft stays a CMS draft: its code already is the
   * pull request's. Null when the branch is not a draft.
   */
  async update(
    projectId: string,
    branch: string,
    { name, runtime }: { name?: string; runtime?: "sandbox" },
  ): Promise<ProjectDraft | null> {
    const row = await this.db
      .updateTable("project_drafts")
      .set({
        ...(name && { name }),
        ...(runtime && {
          runtime: sql<ThreadRuntime>`CASE WHEN preview IS NULL
            THEN ${runtime} ELSE runtime END`,
        }),
      })
      .where("project_id", "=", projectId)
      .where("branch", "=", branch)
      .returningAll()
      .executeTakeFirst();
    return row ? toDraft(row) : null;
  }

  /** False when the branch was not a draft. */
  async remove(projectId: string, branch: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom("project_drafts")
      .where("project_id", "=", projectId)
      .where("branch", "=", branch)
      .executeTakeFirst();
    return result.numDeletedRows > 0n;
  }
}
