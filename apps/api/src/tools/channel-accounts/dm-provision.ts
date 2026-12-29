/**
 * A founder's first direct message to the deployment's number gives their
 * phone a user and an org (`provisionChannelAccount`), in `channelEvent`'s
 * `provision` step, between the policy and the offer: the offer then finds
 * the org's share of the chat and Dex's DM automation, and the first message
 * is answered. A later message gives the org back what answers it, when that
 * is missing.
 */

import { type Kysely, sql } from "kysely";
import { dexUserId } from "@/auth/bot-role";
import { isProvisionalUser } from "@/storage/channel-account-takeover";
import {
  type ChannelAccountRef,
  ChannelAccountStorage,
} from "@/storage/channel-accounts";
import type { InsertedMessage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import { triggerStartsAt } from "./dm-channel";
import type {
  ProvisionChannelAccountInput,
  ProvisionedChannelAccount,
} from "./provision";
import { placeProvisionedOrgPlan } from "./provisioned-plan";

/** A phone's direct chat. A chat known only by its `@lid` has no phone. */
const PHONE_CHAT = /^(\d+)@s\.whatsapp\.net$/;

/** The provision route's limit on a name. */
const MAX_NAME = 200;

/**
 * How old a message may be, when its batch came, and still provision its
 * author: a live DM, or one the worker resent after failures. A backfill's
 * older DMs provision nobody.
 */
const PROVISION_MAX_AGE_MS = 60 * 60_000;

interface DmFounder {
  account: ChannelAccountRef;
  /** Where to read their name: the message's connection and author. */
  connectionId: string;
  authorId: string | null;
  authorName: string | null;
  /** Their earliest such message in the batch (ms): a new org's DM
   *  trigger starts there, so it is answered. */
  since: number;
}

/**
 * The phones that wrote the number's connection a direct message in this
 * batch, once each: live messages addressed to the number (the worker
 * marks a DM addressed unless the number itself sent it), in a phone's
 * chat, no older than `PROVISION_MAX_AGE_MS` when the batch came. Groups,
 * the number's own messages and `@lid` chats give none. Only WhatsApp has
 * these chats.
 */
export function dmFoundersOf(
  source: string,
  messages: readonly InsertedMessage[],
  receivedAt: number,
): DmFounder[] {
  if (source !== "whatsapp") return [];
  const founders = new Map<string, DmFounder>();
  for (const m of messages) {
    if (m.gone || m.addressedConnectionId === null) continue;
    const phone = PHONE_CHAT.exec(m.conversationId)?.[1];
    // A recorded step's output may give the date as text.
    const ts = new Date(m.ts).getTime();
    if (!phone || !(receivedAt - ts <= PROVISION_MAX_AGE_MS)) continue;
    const seen = founders.get(phone);
    if (seen) {
      seen.since = Math.min(seen.since, ts);
      continue;
    }
    founders.set(phone, {
      account: { channel: source, accountId: phone },
      connectionId: m.connectionId,
      authorId: m.authorId,
      authorName: m.authorName,
      since: ts,
    });
  }
  return [...founders.values()];
}

/** A failure no retry passes: no Dex here, the account's address is a
 *  person's login (`provision.ts`), or its org is archived and it may own no
 *  other (a 403, `refuseSecondOrg`). Not a 400: the next try makes another
 *  slug. */
export function provisionNeverPasses(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "DexUserMissingError" ||
      err.name === "ChannelAccountEmailTakenError" ||
      (err.name === "APIError" &&
        "statusCode" in err &&
        err.statusCode === 403))
  );
}

/**
 * Provision each founder whose phone has no account yet, named as the
 * number's connection knows them (`channels.people`, else the message's
 * author name; else `provisionChannelAccount`'s default). A new org's DM
 * trigger is moved back to the founder's first message here, which it
 * would otherwise start too late for.
 *
 * An org already made for the phone is provisioned again when what answers
 * its chat is missing (`answersItsChat`), and put on its plan if it has none:
 * nothing else would, and nobody would answer there. Never a person's org.
 *
 * Goes through every founder, then throws what a retry may pass, a chat that
 * failed to be shared included: the step tries again, and what was
 * provisioned is found mapped.
 */
export async function provisionDmFounders(
  deps: {
    db: Kysely<Database>;
    provision: (
      input: ProvisionChannelAccountInput,
    ) => Promise<ProvisionedChannelAccount>;
  },
  founders: readonly DmFounder[],
): Promise<void> {
  const { db } = deps;
  const dexId = await dexUserId(db);
  const accounts = new ChannelAccountStorage(db);
  const provision = async (founder: DmFounder) => {
    const account = await accounts.get(founder.account);
    if (account) {
      const { userId, organizationId } = account;
      if (!(await isProvisionalUser(db, userId, founder.account))) return;
      if (dexId && (await answersItsChat(db, organizationId, founder, dexId))) {
        // Not waited for: it asks the AI gateway, and the worker waits for
        // this batch's answer. It never throws.
        void placeProvisionedOrgPlan(organizationId, dexId);
        return;
      }
    }
    const made = await deps.provision({
      ...founder.account,
      accountName: (await nameOf(db, founder)).slice(0, MAX_NAME),
    });
    if (made.created) {
      await startDmTriggersAt(db, made.organizationId, founder);
    }
    if (made.chatFailed) {
      throw new Error("A founder's chat was not shared with their org.");
    }
  };
  const failures: unknown[] = [];
  for (const founder of founders) {
    await provision(founder).catch((err) => failures.push(err));
  }
  if (failures.length > 0) {
    throw failures.find((err) => !provisionNeverPasses(err)) ?? failures[0];
  }
}

/** Whether the org has what answers the founder's chat with the number: the
 *  channel, stored with its automation, and Dex as a member. */
async function answersItsChat(
  db: Kysely<Database>,
  organizationId: string,
  founder: DmFounder,
  dexId: string,
): Promise<boolean> {
  const chat = await db
    .selectFrom("channels.connections")
    .select("id")
    .where("organization_id", "=", organizationId)
    .where("virtual_origin_id", "=", founder.connectionId)
    .executeTakeFirst();
  const dex = await db
    .selectFrom("member")
    .select("id")
    .where("organizationId", "=", organizationId)
    .where("userId", "=", dexId)
    .executeTakeFirst();
  return chat !== undefined && dex !== undefined;
}

async function nameOf(
  db: Kysely<Database>,
  founder: DmFounder,
): Promise<string> {
  const person = founder.authorId
    ? await db
        .selectFrom("channels.people")
        .select("name")
        .where("connection_id", "=", founder.connectionId)
        .where("external_id", "=", founder.authorId)
        .executeTakeFirst()
    : undefined;
  return (person?.name ?? founder.authorName ?? "").trim();
}

/** The new org's triggers on its share of the number's chats, started at
 *  the founder's first message when they start after it. */
async function startDmTriggersAt(
  db: Kysely<Database>,
  organizationId: string,
  founder: DmFounder,
): Promise<void> {
  const triggers = await db
    .selectFrom("automation_triggers as t")
    .innerJoin("automations as a", "a.id", "t.automation_id")
    .innerJoin("channels.connections as c", "c.id", "t.connection_id")
    .select(["t.id", "t.created_at"])
    .where("a.organization_id", "=", organizationId)
    .where("c.organization_id", "=", organizationId)
    .where("c.virtual_origin_id", "=", founder.connectionId)
    .execute();
  const at = new Date(founder.since).toISOString();
  for (const t of triggers) {
    if (triggerStartsAt(String(t.created_at)) <= founder.since) continue;
    await sql`UPDATE automation_triggers SET created_at = ${at}
      WHERE id = ${t.id}`.execute(db);
  }
}
