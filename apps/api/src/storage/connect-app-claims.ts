import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import type { Kysely } from "kysely";
import type { CredentialVault } from "../encryption/credential-vault";
import type { Database } from "./types";

/** How long a connect-app link lives. */
export const CONNECT_APP_CLAIM_TTL_SECONDS = 15 * 60;

/**
 * How long an OAuth attempt the link started may come back. Starting needs a
 * live link; the consent screen can outlast the link by this much.
 */
export const CONNECT_APP_ATTEMPT_TTL_SECONDS = 10 * 60;

export interface ConnectAppClaim {
  id: string;
  organizationId: string;
  connectionId: string;
  botName: string | null;
  botPhone: string | null;
  expiresAt: Date;
  usedAt: Date | null;
}

export type ConnectAppClaimStatus = "ready" | "used" | "expired";

/** A used link stays used after it expires: it did its job. */
export function claimStatus(
  claim: Pick<ConnectAppClaim, "expiresAt" | "usedAt">,
  now: Date = new Date(),
): ConnectAppClaimStatus {
  if (claim.usedAt) return "used";
  if (claim.expiresAt.getTime() <= now.getTime()) return "expired";
  return "ready";
}

/** The OAuth attempt a link started, as the callback needs it. */
export interface ConnectAppAttempt {
  nonce: string;
  codeVerifier: string;
  clientId: string;
  clientSecret: string | null;
  tokenEndpoint: string;
  redirectUri: string;
  resource: string | null;
}

/** Connect-app links and the OAuth attempt each one holds (migration 294). */
export class ConnectAppClaimStorage {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly vault: CredentialVault,
  ) {}

  async create(input: {
    organizationId: string;
    connectionId: string;
    botName?: string | null;
    botPhone?: string | null;
  }): Promise<ConnectAppClaim> {
    const row = await this.db
      .insertInto("connect_app_claims")
      .values({
        id: generatePrefixedId("cac"),
        organization_id: input.organizationId,
        connection_id: input.connectionId,
        bot_name: input.botName ?? null,
        bot_phone: input.botPhone ?? null,
        expires_at: new Date(Date.now() + CONNECT_APP_CLAIM_TTL_SECONDS * 1000),
      })
      .returning([
        "id",
        "organization_id",
        "connection_id",
        "bot_name",
        "bot_phone",
        "expires_at",
        "used_at",
      ])
      .executeTakeFirstOrThrow();
    return claimOf(row);
  }

  /** The link in any state: the page says which. */
  async find(id: string): Promise<ConnectAppClaim | null> {
    const row = await this.db
      .selectFrom("connect_app_claims")
      .select([
        "id",
        "organization_id",
        "connection_id",
        "bot_name",
        "bot_phone",
        "expires_at",
        "used_at",
      ])
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? claimOf(row) : null;
  }

  /**
   * Record a new OAuth attempt on a live link, replacing any earlier one.
   * False when the link was used, expired, or isn't this org's.
   */
  async beginAttempt(
    id: string,
    organizationId: string,
    attempt: ConnectAppAttempt,
  ): Promise<boolean> {
    const now = new Date();
    const result = await this.db
      .updateTable("connect_app_claims")
      .set({
        oauth_nonce: attempt.nonce,
        oauth_code_verifier: await this.vault.encrypt(attempt.codeVerifier),
        oauth_client_id: attempt.clientId,
        oauth_client_secret: attempt.clientSecret
          ? await this.vault.encrypt(attempt.clientSecret)
          : null,
        oauth_token_endpoint: attempt.tokenEndpoint,
        oauth_redirect_uri: attempt.redirectUri,
        oauth_resource: attempt.resource,
        oauth_started_at: now,
      })
      .where("id", "=", id)
      .where("organization_id", "=", organizationId)
      .where("used_at", "is", null)
      .where("expires_at", ">", now)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }

  /**
   * Spend the link for the attempt `nonce` names: marked used first and only
   * once, so a replayed or concurrent callback gets nothing. Returns the
   * attempt, or null when the nonce isn't the live attempt's.
   */
  async spend(
    id: string,
    nonce: string,
  ): Promise<{ claim: ConnectAppClaim; attempt: ConnectAppAttempt } | null> {
    const startedAfter = new Date(
      Date.now() - CONNECT_APP_ATTEMPT_TTL_SECONDS * 1000,
    );
    const row = await this.db
      .updateTable("connect_app_claims")
      .set({ used_at: new Date(), oauth_nonce: null })
      .where("id", "=", id)
      .where("used_at", "is", null)
      .where("oauth_nonce", "=", nonce)
      .where("oauth_started_at", ">", startedAfter)
      .returningAll()
      .executeTakeFirst();
    if (
      !row?.oauth_code_verifier ||
      !row.oauth_client_id ||
      !row.oauth_token_endpoint ||
      !row.oauth_redirect_uri
    ) {
      return null;
    }
    return {
      claim: claimOf(row),
      attempt: {
        nonce,
        codeVerifier: await this.vault.decrypt(row.oauth_code_verifier),
        clientId: row.oauth_client_id,
        clientSecret: row.oauth_client_secret
          ? await this.vault.decrypt(row.oauth_client_secret)
          : null,
        tokenEndpoint: row.oauth_token_endpoint,
        redirectUri: row.oauth_redirect_uri,
        resource: row.oauth_resource,
      },
    };
  }

  /**
   * After a spend: forget the attempt. `succeeded: false` gives the link back
   * (it can start again while it lives); true keeps it used.
   */
  async settle(id: string, succeeded: boolean): Promise<void> {
    await this.db
      .updateTable("connect_app_claims")
      .set({
        ...(succeeded ? {} : { used_at: null }),
        oauth_nonce: null,
        oauth_code_verifier: null,
        oauth_client_secret: null,
        oauth_started_at: null,
      })
      .where("id", "=", id)
      .execute();
  }

  /** The person declined at the provider: drop that attempt, keep the link. */
  async abandon(id: string, nonce: string): Promise<void> {
    await this.db
      .updateTable("connect_app_claims")
      .set({
        oauth_nonce: null,
        oauth_code_verifier: null,
        oauth_client_secret: null,
        oauth_started_at: null,
      })
      .where("id", "=", id)
      .where("used_at", "is", null)
      .where("oauth_nonce", "=", nonce)
      .execute();
  }
}

function claimOf(row: {
  id: string;
  organization_id: string;
  connection_id: string;
  bot_name: string | null;
  bot_phone: string | null;
  expires_at: Date;
  used_at: Date | null;
}): ConnectAppClaim {
  return {
    id: row.id,
    organizationId: row.organization_id,
    connectionId: row.connection_id,
    botName: row.bot_name,
    botPhone: row.bot_phone,
    expiresAt: new Date(row.expires_at),
    usedAt: row.used_at ? new Date(row.used_at) : null,
  };
}
