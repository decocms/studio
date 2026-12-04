/**
 * Whether the channels hub already has a message of one conversation of a
 * connection's account. Studio's own copy of a message arrives with the
 * forwarder's next pass (`dbos-hub-forwarder.ts`, about a minute and a half
 * behind the hub), so an action on a message that just arrived (an emoji on
 * it, an answer to it) asks the hub when Studio's copy doesn't have it yet.
 * The conversation itself is checked against Studio's copy first: this only
 * says the message belongs to it.
 */
import { Pool } from "pg";
import { getSettings } from "@/settings";

/** Only recent messages are looked up here: older ones are in Studio's copy. */
const RECENT = "1 day";

let pool: Pool | null = null;

/** A small read-only pool of its own, apart from the forwarder's. */
function lookupPool(connectionString: string): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString,
      max: 2,
      statement_timeout: 5_000,
      options: "-c default_transaction_read_only=on",
    });
    pool.on("error", (err) =>
      console.warn(`[channels-hub-lookup] pool error: ${err.message}`),
    );
  }
  return pool;
}

export interface HubMessageTarget {
  /** The worker (`whatsapp`, …) and the connection's account there. */
  source: string;
  account: string;
  conversationId: string;
  messageId: string;
}

/**
 * Whether `source`'s hub copy of `account` has the message in the
 * conversation: one the account indexes (its primary connection), not
 * personal, not deleted, from the last day.
 */
export async function hubHoldsMessage(
  source: Pick<Pool, "query">,
  target: HubMessageTarget,
): Promise<boolean> {
  const { rows } = await source.query(
    `SELECT 1 FROM channels.conversations c
      JOIN channels.messages m ON m.conversation_id = c.id
      WHERE c.primary_connection = $1 AND c.external_id = $2
        AND c.personal_owner IS NULL AND m.personal_owner IS NULL
        AND m.external_id = $3 AND m.deleted_at IS NULL
        AND m.ts > now() - interval '${RECENT}'
      LIMIT 1`,
    [
      `${target.source}:${target.account}`,
      target.conversationId,
      target.messageId,
    ],
  );
  return rows.length > 0;
}

/**
 * The same check on this Studio's hub; false when it has none configured or
 * the hub doesn't answer, so the action is refused as it would be without it.
 */
export async function hubHasMessage(
  target: HubMessageTarget,
): Promise<boolean> {
  const url = getSettings().channelsSourceDatabaseUrl;
  if (!url) return false;
  try {
    return await hubHoldsMessage(lookupPool(url), target);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "channels_hub_lookup_failed",
        source: target.source,
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      }),
    );
    return false;
  }
}
