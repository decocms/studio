import type { Kysely } from "kysely";
import type { Database } from "./types";

/**
 * `wordpress_connect_states` (migration 300): single-use proof that a
 * WordPress authorize-application redirect was started by an org+user for
 * one site. WordPress echoes only the id back, in the success URL's query.
 */

const STATE_TTL_MS = 10 * 60 * 1000;

export interface WordpressConnectState {
  organizationId: string;
  userId: string;
  /** The WordPress address (`siteurl`), which WordPress echoes back. */
  siteUrl: string;
  /** The site address (`home`), where its REST API answers. */
  homeUrl: string;
  expiresAt: Date;
}

export class WordpressConnectStateStorage {
  constructor(private readonly db: Kysely<Database>) {}

  /** Abandoned rows are pruned here, scoped to the org starting a flow. */
  async create(
    state: Omit<WordpressConnectState, "expiresAt">,
    now = new Date(),
  ): Promise<string> {
    await this.db
      .deleteFrom("wordpress_connect_states")
      .where("organization_id", "=", state.organizationId)
      .where("expires_at", "<", now)
      .execute();
    const id = crypto.randomUUID();
    await this.db
      .insertInto("wordpress_connect_states")
      .values({
        id,
        organization_id: state.organizationId,
        user_id: state.userId,
        site_url: state.siteUrl,
        home_url: state.homeUrl,
        expires_at: new Date(now.getTime() + STATE_TTL_MS),
      })
      .execute();
    return id;
  }

  /**
   * Read and delete a state in one statement, whoever asks: a second use,
   * expired or not, finds nothing. The caller checks expiry and owner.
   */
  async consume(id: string): Promise<WordpressConnectState | null> {
    const row = await this.db
      .deleteFrom("wordpress_connect_states")
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirst();
    if (!row) return null;
    return {
      organizationId: row.organization_id,
      userId: row.user_id,
      siteUrl: row.site_url,
      homeUrl: row.home_url,
      expiresAt:
        row.expires_at instanceof Date
          ? row.expires_at
          : new Date(row.expires_at),
    };
  }
}
