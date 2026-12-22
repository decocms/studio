import { createHash } from "node:crypto";
import { Cron } from "croner";
import { type Kysely, sql } from "kysely";
import { DEX_EMAIL } from "@decocms/shared/auth/bot-account";
import { generatePrefixedId } from "@decocms/shared/utils/generate-id";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";
import { getDecopilotId } from "@decocms/shared/sdk";
import type { ChannelMessageTriggerConfig } from "@decocms/shared/automations/channel-message";
import {
  CHANNEL_TRIGGER,
  conversationOn,
  conversationTriggerConfig,
} from "@decocms/shared/automations/channel-trigger";
import { dexUserId } from "@/auth/bot-role";
import { ensureDexAutomation } from "@/automations/builtin";
import { createAutomationsStorage } from "@/storage/automations";
import type { ChannelAccountRef } from "@/storage/channel-accounts";
import { ChannelsStorage } from "@/storage/channels";
import { OrganizationSettingsStorage } from "@/storage/organization-settings";
import type { Database } from "@/storage/types";
import type { InstructionFileRef } from "@/automations/turn-instructions";
import { normalizeMessages } from "@/tools/automations/normalize-messages";
import { followUpInstruction } from "@/tools/channels/follow-up-instruction";
import {
  CONVERSATIONAL_EVENT_TYPES,
  MESSAGE_EVENT,
} from "@/tools/channels/trigger-events";
import {
  SHARE_KEY_FEED_TOOL,
  SHARE_KEY_SEND_TOOL,
  SHARE_KEY_TOOLS,
  shareKeyMetadata,
  virtualOriginExternalId,
} from "@/tools/channels/virtual";
import { callWorkerTool } from "@/tools/channels/worker";

/**
 * The Studio channel connection whose direct chats a provisioned account's
 * organization gets as a channel. Deployment configuration only: whoever
 * calls provision can't name a connection to share.
 */
export const DM_SOURCE_CONNECTION_ENV = "CHANNELS_PROVISION_DM_CONNECTION_ID";

/** The label key, in the source connection's organization, of these chats. */
const DM_LABEL_KEY = "channel-account";

/** Mints a share key server-side, as Better Auth's `createApiKey` does. */
export interface ShareKeyIssuer {
  createApiKey(input: {
    body: {
      name: string;
      userId: string;
      permissions: Record<string, string[]>;
      metadata: Record<string, unknown>;
    };
  }): Promise<{ id: string; key: string }>;
}

export interface DmChannelDeps {
  db: Kysely<Database>;
  vault: { encrypt(plain: string): Promise<string> };
  issuer: ShareKeyIssuer;
}

type DmChannelResult =
  | { status: "off" }
  | { status: "present"; connectionId?: string }
  | { status: "added"; connectionId: string }
  | { status: "skipped"; reason: string };

/**
 * The conversation id the source gives an account's direct chat with the
 * connection's number. Only WhatsApp: a phone's chat is `<digits>@s.whatsapp.net`.
 */
export function dmConversationId(account: ChannelAccountRef): string | null {
  if (account.channel !== "whatsapp") return null;
  return /^\d+$/.test(account.accountId)
    ? `${account.accountId}@s.whatsapp.net`
    : null;
}

/**
 * Gives an account's organization its direct chat with the deployment's
 * number as a channel, the way a group is shared with a customer's org: in
 * the organization that holds the number's connection
 * (`CHANNELS_PROVISION_DM_CONNECTION_ID`), the chat gets a label value of
 * its own and external visibility; a share key that reads and sends there,
 * and starts the org's message-trigger automations on its messages, is
 * minted; and the account's org stores it as a virtual connection. The
 * chat is stored empty first when the source hasn't sent it yet, so the
 * channel works before the hub forwarder copies the first message.
 *
 * The key is issued by `issuerUserId` (Dex): a send through the channel goes
 * out as the number, recorded under that user's name.
 *
 * A virtual connection to the source already in the org means done: nothing
 * is labeled, minted or changed again, so a person's later choice (a key
 * revoked, the chat made internal) stands. The caller serializes calls for
 * one account. Unset, or a source that can't be shared (missing, another
 * channel, not linked, channels off there, the issuer not a member there),
 * skips with a reason instead of failing: the account still gets its org.
 */
export async function shareDmChannel(
  deps: DmChannelDeps,
  input: {
    account: ChannelAccountRef;
    organizationId: string;
    issuerUserId: string;
  },
): Promise<DmChannelResult> {
  const sourceId = process.env[DM_SOURCE_CONNECTION_ENV]?.trim();
  if (!sourceId) return { status: "off" };
  const { db } = deps;
  const channels = new ChannelsStorage(db);
  const settings = new OrganizationSettingsStorage(db);

  const conversationId = dmConversationId(input.account);
  if (!conversationId) {
    return { status: "skipped", reason: "no_direct_chat_id" };
  }
  const source = await channels.connectionById(sourceId);
  if (!source) return { status: "skipped", reason: "source_missing" };
  if (source.virtual || !source.linked) {
    return { status: "skipped", reason: "source_not_linked" };
  }
  if (source.source !== input.account.channel) {
    return { status: "skipped", reason: "source_other_channel" };
  }
  if (source.organizationId === input.organizationId) {
    return { status: "skipped", reason: "source_same_org" };
  }

  const present = (
    await channels.listVirtualConnections(input.organizationId)
  ).find((c) => c.originId === source.id);
  if (present) return { status: "present", connectionId: present.id };

  const sourceOrg = await db
    .selectFrom("organization")
    .select(["id", "slug", "name"])
    .where("id", "=", source.organizationId)
    .executeTakeFirst();
  if (!sourceOrg) return { status: "skipped", reason: "source_missing" };
  if (
    !orgFlagEnabled(
      (await settings.get(source.organizationId))?.flags,
      "channels_enabled",
    )
  ) {
    return { status: "skipped", reason: "source_channels_off" };
  }
  const issuerIsMember = await db
    .selectFrom("member")
    .select("id")
    .where("organizationId", "=", source.organizationId)
    .where("userId", "=", input.issuerUserId)
    .executeTakeFirst();
  if (!issuerIsMember) {
    return { status: "skipped", reason: "issuer_not_member" };
  }

  const account = `${input.account.channel}:${input.account.accountId}`;
  const label = await channels.createLabel(source.organizationId, {
    key: DM_LABEL_KEY,
    value: account,
  });
  if (!label.value) throw new Error("The label value was not created.");
  const labelValueId = label.value.id;
  await channels.ensureConversation(source.organizationId, source.id, {
    id: conversationId,
    kind: "direct",
  });
  const labeled = await channels.labelConversation(source.organizationId, {
    connectionId: source.id,
    conversationId,
    add: [labelValueId],
    remove: [],
    visibility: "external",
  });
  // Moved to another connection of that org between the two calls.
  if (!labeled) return { status: "skipped", reason: "conversation_moved" };

  const key = await deps.issuer.createApiKey({
    body: {
      name: `DM ${account}`.slice(0, 64),
      userId: input.issuerUserId,
      permissions: {
        self: [...SHARE_KEY_TOOLS, SHARE_KEY_SEND_TOOL, SHARE_KEY_FEED_TOOL],
      },
      metadata: shareKeyMetadata(sourceOrg, [labelValueId], {
        canSend: true,
        events: true,
      }),
    },
  });
  const revoke = () => sql`DELETE FROM apikey WHERE id = ${key.id}`.execute(db);
  try {
    const created = await channels.createVirtualConnection({
      organizationId: input.organizationId,
      source: source.source,
      // One per origin, whatever key it holds: a second can't be stored.
      externalId: virtualOriginExternalId(source.id),
      createdBy: input.issuerUserId,
      encryptedKey: await deps.vault.encrypt(key.key),
      originId: source.id,
    });
    if (!created) {
      await revoke();
      return { status: "present" };
    }
    // Channels are off by default; one turned off on purpose stays off.
    const flags = (await settings.get(input.organizationId))?.flags;
    if (flags?.channels_enabled === undefined) {
      await settings.upsert(input.organizationId, {
        flags: { channels_enabled: true },
      });
    }
    return { status: "added", connectionId: created.id };
  } catch (err) {
    // Nothing holds the key: it must not stay valid.
    await revoke();
    throw err;
  }
}

/**
 * The Studio thread the channels worker opens for an account's direct chat
 * with the number, in the account's org: its `messageUuid` of
 * `<number's account>/<phone>|<chat>/<org>/wa:<phone>` (apps/whatsapp ask.ts
 * in the channels repo), a UUID cut from the seed's SHA-256. The number's
 * account is the source connection's external id.
 */
export function dmThreadId(input: {
  bot: string;
  phone: string;
  chat: string;
  organizationId: string;
}): string {
  const { bot, phone, chat, organizationId } = input;
  const h = createHash("sha256")
    .update(`${bot}/${phone}|${chat}/${organizationId}/wa:${phone}`)
    .digest();
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x50;
  h[8] = ((h[8] ?? 0) & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/**
 * When Studio starts answering the direct chats (`ensureDmAutomation`): a
 * trigger takes no message sent before it starts (`triggerStartsAt`), which
 * is this. From here on Studio takes a direct chat's message only when the
 * channels worker hands it over (`handed_over`), and the worker answers the
 * ones it doesn't, so no message is answered twice, nor by neither.
 *
 * The worker has a date of its own (`DM_CUTOVER_AT`, apps/whatsapp/src/ask.ts)
 * and until then hands over only its test phones. A message it hands over
 * from before this date is taken by no trigger, and the worker answers it. Every
 * trigger of `ensureDmAutomation` starts at this date (`DM_CUTOVER_PENDING`).
 */
export const DM_CUTOVER_AT = "2026-12-18T21:00:00.000Z";

/**
 * The `created_at` of a direct chat's trigger (migration 309,
 * `ensureDmAutomation`, before the cutover and after): read as
 * `DM_CUTOVER_AT`, whatever that is now.
 */
export const DM_CUTOVER_PENDING = "2099-01-01T00:00:00.000Z";

let cutoverAt = Date.parse(DM_CUTOVER_AT);

/** The cutover, in ms: `DM_CUTOVER_AT`, unless a test moved it. */
export const dmCutoverAt = () => cutoverAt;

/** Tests only: move the cutover to `at` (ms), so their messages can be
 *  dated near now and past it; null puts `DM_CUTOVER_AT` back. */
export function setDmCutoverForTest(at: number | null): void {
  cutoverAt = at ?? Date.parse(DM_CUTOVER_AT);
}

/** When a message trigger starts taking messages, in ms. */
export function triggerStartsAt(createdAt: string): number {
  const at = Date.parse(createdAt);
  return at === Date.parse(DM_CUTOVER_PENDING) ? dmCutoverAt() : at;
}

/** Whether a message sent at `ts` (ms) is from the cutover on: only then
 *  does a founder's DM go by the hand-over (`handed_over`, `channel-message.ts`). */
export const afterDmCutover = (ts: number) => ts >= dmCutoverAt();

/** The deployment's number's connection (`DM_SOURCE_CONNECTION_ENV`): the
 *  only one whose ingest hands a founder's DM over. Null when unset. */
export const dmSourceConnectionId = () =>
  process.env[DM_SOURCE_CONNECTION_ENV]?.trim() || null;

/** Past this a "typing…" is the next one's to show. */
const TYPING_TIMEOUT_MS = 5_000;

/**
 * Shows "typing…" in a founder's direct chat, on the message `messageId`, as
 * the deployment's number: the worker's own tool, which no agent can call.
 */
export function showDmTyping(db: Kysely<Database>) {
  return async (chat: string, messageId: string): Promise<void> => {
    const sourceId = dmSourceConnectionId();
    if (!sourceId) return;
    const channels = new ChannelsStorage(db);
    const source = await channels.connectionById(sourceId);
    const number =
      source && (await channels.actionTarget(source.organizationId, source.id));
    if (!number?.linked) return;
    await callWorkerTool(
      number.source,
      "typing",
      { bot: number.externalId, chat, message_id: messageId },
      { viewer: DEX_EMAIL },
      TYPING_TIMEOUT_MS,
    );
  };
}

/**
 * Dex's DM automation's trigger, as `ensureDmAutomation` makes it: Dex's,
 * on one conversation of one connection, continuing a thread. Only it takes
 * a founder's DM handed over (`handed`), follows the worker's thread
 * (`agent_thread_id`) and tells the founder of a turn it lost.
 */
export function isDexDmTrigger(
  createdBy: string,
  config: Pick<
    ChannelMessageTriggerConfig,
    "thread_id" | "connection_ids" | "conversation_ids"
  > | null,
  dexId: string | null,
): boolean {
  return (
    !!dexId &&
    createdBy === dexId &&
    !!config?.thread_id &&
    config.connection_ids?.length === 1 &&
    config.conversation_ids?.length === 1
  );
}

/** Dex's instructions for founders, which deco's team edits in Studio's
 *  Library: files of deco's organization, shared by link. The prompt names
 *  the other two. */
const DEX_LIBRARY = {
  orgSlug: "decocms",
  paths: [
    "dex-startups/prompt.md",
    "dex-startups/skill.md",
    "dex-startups/design.md",
  ],
} as const;

/** Where a run reads the prompt when Studio hasn't put it in the
 *  conversation: a deployment without deco's organization. */
const DM_PROMPT_URL =
  "https://studio.decocms.com/api/decocms/fs/home/read?path=dex-startups%2Fprompt.md";

/**
 * The files of Dex's instructions, for Studio to put in a founder's turn
 * when they change (`turn-instructions.ts`). None where deco's
 * organization doesn't exist.
 */
export async function dexLibraryFiles(
  db: Kysely<Database>,
): Promise<InstructionFileRef[]> {
  const org = await db
    .selectFrom("organization")
    .select("id")
    .where("slug", "=", DEX_LIBRARY.orgSlug)
    .executeTakeFirst();
  return org
    ? DEX_LIBRARY.paths.map((path) => ({
        organizationId: org.id,
        path,
        publicOnly: true,
      }))
    : [];
}

/** How a turn is told to follow Dex's instructions. Studio puts them in the
 *  conversation (`dexLibraryFiles`); the model reads them only where it
 *  didn't. */
const HOW_TO_BEHAVE = `How to behave: Dex's instructions for founders, which deco's team edits in Studio's Library. Studio puts their current text in this conversation whenever they change, in a message that starts with "Current instructions": follow the latest one. Only when the conversation has none, read them: curl -s "${DM_PROMPT_URL}". Then follow them.`;

/** What Dex's DM automations stored until Studio put the instructions in
 *  the conversation: the model chose when to read them again, by the day,
 *  and long threads kept answering from old copies. */
const EARLIER_DAY_RULE = `How to behave: Dex's instructions for founders, which deco's team edits in Studio's Library. When this conversation doesn't have them yet, or its copy was read on an earlier day, read them: curl -s "${DM_PROMPT_URL}". Then follow them.`;

/** How a run on the chat sends it a message. */
const dmSendCall = (connectionId: string, chat: string) =>
  `CHANNELS_ACTION_SEND {"connection_id": "${connectionId}", "tool": "send_message", "arguments": {"group_jid": "${chat}", "text": …}}`;

/** How Dex speaks in the chat: only through tools. Studio never sends its
 *  text (`dm-answer.ts`). */
const onlyToolsSpeak = (connectionId: string, chat: string) =>
  `Your final text reaches nobody here (unlike what the instructions may say of the bot passing it on): every answer is sent with ${dmSendCall(connectionId, chat)}.`;

/** What Dex's DM automations made from studio#9036 on still store: Studio
 *  sent their final text, and no longer does. */
const finalTextSpeaks = (connectionId: string, chat: string) =>
  `Your final text is what the founder receives: when your turn ends, Studio sends it to this chat, as the instructions say of the bot passing it on. So don't send the answer with send_message: use it only for an image, or for a short note before long work, with ${dmSendCall(connectionId, chat)}. When there is nothing more to say, end with "[sem-dados]".`;

/** The instructions of Dex's DM automation as its turn is told them now:
 *  one stored while Studio sent the final text says that only tools speak,
 *  and one stored while the model chose when to read Dex's instructions
 *  says Studio sends them. Anything a person changed there stays. */
export const currentDmInstructions = (
  text: string,
  connectionId: string,
  chat: string,
) =>
  text
    .split(finalTextSpeaks(connectionId, chat))
    .join(onlyToolsSpeak(connectionId, chat))
    .split(EARLIER_DAY_RULE)
    .join(HOW_TO_BEHAVE);

/** How Dex reaches a founder more than 24 hours after their last message:
 *  only in one of the number's templates, which send_message takes. */
const DM_TEMPLATES_NOTE =
  'More than 24 hours after the founder\'s last message, WhatsApp delivers only an approved template: send_message then takes "template", the one that fits what you are saying: "dex_daily" for the day\'s idea or improvement for their site, "dex_update" for news about something already done for them (a change went live, a PR was merged, a build finished), "dex_follow_up" only to pick up something you both agreed on that is still open. "text" is then only the middle of the message, one paragraph: no greeting ("Bom dia", "Oi", their name), no sign-off and no closing question or choices, since the template already opens and closes it. Sent without one there, nothing goes and the error says which fits: send it again with that template, once.';

/** The choices that decide Dex's permission request from the chat
 *  (`permission-requests/grant-tap.ts`). */
export const GRANT_APPROVE = "Autorizar";
export const GRANT_DENY = "Agora não";

/** The Studio tools (`self`) a tap may grant for good: the founder reads only
 *  Dex's words there. Any other request is decided in the browser. */
export const TAP_PERMISSIONS: readonly string[] = ["CHANGE_REQUEST_MERGE"];

/** What granting `TAP_PERMISSIONS` means, in the founder's language. A tap
 *  approves only a message with this on a line of its own, whatever else
 *  Dex wrote there. Update it with the list. */
export const TAP_CONSENT =
  "Isso dá ao Dex permissão permanente para publicar mudanças no seu site.";

/** How Dex asks the founder for a permission in the chat. */
const DM_GRANT_NOTE = `To ask the founder for a permission you lack (PERMISSION_REQUEST_CREATE, role_grant), send one message (no "---" in it) that says in plain words what it lets you do, why, and that you keep it from then on, with the returned url unchanged, as plain text on a line of its own (not "[link]"), and no other request's url. Only when the request asks for nothing but ${TAP_PERMISSIONS.join(", ")} under "self", also put this sentence in it word for word, on a line of its own, "${TAP_CONSENT}", and end that message with exactly "[opção] ${GRANT_APPROVE}" and "[opção] ${GRANT_DENY}": a tap on either decides it (without that sentence, a tap on "${GRANT_APPROVE}" doesn't), and the url stays for deciding it in the browser. Ask for that permission in a request of its own. For any other permission offer no such choices, since a tap decides nothing there: say to open the url and decide it in the browser. When the founder answers, read it with PERMISSION_REQUEST_GET before going on; if they tapped and it is still pending, read it once more, then ask them to use the url.`;

/** What a founder's chat on Dex's built-in is told on each turn, as stored
 *  messages: the built-in keeps one prompt for every channel. */
export const dmInstructions = (connectionId: string, chat: string) =>
  JSON.stringify([dmSystemMessage(connectionId, chat, onlyToolsSpeak)]);

/**
 * What the channels worker tells each run on the chat (its `contextMessage`)
 * and doesn't change between turns, sent with every turn. Dex's
 * instructions are named, not copied: Studio puts their current text in the
 * conversation when they change.
 * `howToAnswer`: whether the run's final text reaches the founder.
 */
function dmSystemMessage(
  connectionId: string,
  chat: string,
  howToAnswer: typeof onlyToolsSpeak,
) {
  const text = [
    "This is a founder's private WhatsApp conversation with Dex's number. You act as the number's bot: your own user in this organization, with only the role you were given here, not as the founder.",
    HOW_TO_BEHAVE,
    'The channel shows plain text only (no markdown, no tables), up to 3000 characters a message, with buttons. To offer choices, end the answer with one line per choice, "[opção] <choice>": up to 3 of at most 20 characters show as buttons, up to 10 of at most 24 as a list, otherwise as numbered lines; a tap comes back as the choice\'s text. To send a link as a button that opens it, put it on a line of its own, "[link] <label of at most 20 characters> | <https url>": one per message, and not in a message with choices. A line with only "---" starts a new message (3 at most: what is past the third joins it).',
    DM_GRANT_NOTE,
    "Say dates and times in Brasília time (America/Sao_Paulo); the messages' times here are UTC.",
    DM_TEMPLATES_NOTE,
    `${howToAnswer(connectionId, chat)} For an image, save it in the organization's files and add "image_path": "/app/org/home/<path>" (JPEG, PNG or WebP up to 5 MB), with "text" as its caption. The founder's own tools go the same way, with "chat": "${chat}": "invite" {"chat", "phone"}, "daily_ready" {"chat", "image_url", "preview_url", "summary"}, "preview_link" {"chat", "preview_url"}, "react_message" {"chat", "message_id", "emoji"}. The 9:00 morning message is the automation "Melhoria da manhã (9h)": when the founder asks to stop it, or to get it again, set its active to false or true with AUTOMATION_UPDATE.`,
  ].join("\n\n");
  return { role: "system", parts: [{ type: "text", text }] };
}

/**
 * Takes out the automation an earlier release made on the chat's channel in
 * this org (provisioning, migration 308), only while it is still exactly as
 * made: by the account's user, off, never edited (`updated_at`), its
 * messages, model and agent as made, and one trigger, that release's, never
 * fired (as migration 323 copied it to a `channel_trigger`, conversation
 * on). It never ran, so
 * nothing refers to it; one a person turned on or changed in any way
 * stands. Only
 * when `ensureDmAutomation` can then add Dex's (run both in one
 * transaction). Returns how many went.
 */
export async function dropEarlierDmAutomation(
  db: Kysely<Database>,
  input: {
    organizationId: string;
    dexId: string;
    connectionId: string;
    chat: string;
  },
): Promise<number> {
  const conversational = sql.join(
    [...CONVERSATIONAL_EVENT_TYPES].map((type) => sql`${type}`),
  );
  const { numAffectedRows } = await sql`
    DELETE FROM automations a
    WHERE a.organization_id = ${input.organizationId}
      AND a.created_by <> ${input.dexId}
      AND a.name = 'Dex on WhatsApp' AND NOT a.active AND a.system_key IS NULL
      AND a.updated_at = a.created_at
      AND a.messages = '[]' AND a.models::jsonb = '{"tier":"smart"}'::jsonb
      AND a.tools IS NULL
      AND a.virtual_mcp_id = ${getDecopilotId(input.organizationId)}
      AND (SELECT count(*) FROM automation_triggers o
        WHERE o.automation_id = a.id) = 1
      -- Dex's then takes its place (ensureDmAutomation): the channel is
      -- still a virtual one there, and no other automation names it.
      AND EXISTS (SELECT 1 FROM channels.connections v
        WHERE v.id = ${input.connectionId}
          AND v.organization_id = a.organization_id
          AND v.virtual_origin_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM automation_triggers x
        JOIN automations xa ON xa.id = x.automation_id
        WHERE xa.organization_id = a.organization_id AND xa.id <> a.id
          AND x.type = ${CHANNEL_TRIGGER}
          AND x.event_type IN (${conversational})
          AND x.connection_id = ${input.connectionId}
          AND x.params::jsonb -> 'conversation' = 'true'::jsonb)
      AND EXISTS (
        SELECT 1 FROM automation_triggers t
        WHERE t.automation_id = a.id AND t.type = ${CHANNEL_TRIGGER}
          AND t.event_type IN (${conversational})
          AND t.connection_id = ${input.connectionId}
          AND t.last_run_at IS NULL
          AND t.params::jsonb ? 'thread_id'
          AND t.params::jsonb - 'thread_id' = ${JSON.stringify({
            conversation_ids: [input.chat],
            segmentation: { idle_gap_s: null },
            conversation: true,
          })}::jsonb
      )
  `.execute(db);
  return Number(numAffectedRows ?? 0);
}

/**
 * What answers the direct chat in the account's org: a trigger of the org's
 * Dex built-in (`ensureDexAutomation`, made here when the org has none), a
 * `channel_trigger` on the message event of the chat's virtual connection,
 * conversation on, whose turns continue the thread the worker already keeps
 * for the chat as Dex (`thread_id`, `dmThreadId`) and never split it
 * (`idle_gap_s: null`). Its turns are told the chat's instructions
 * (`dmInstructions`) in place of the built-in's prompt. The built-in's own
 * trigger, on every connection, is off for WhatsApp by default
 * (`DEX_DEFAULT_EVENTS`), and from the cutover only this one is offered the
 * chat (`dexOnly` in `dispatchChannelMessages`).
 *
 * Its trigger starts at `DM_CUTOVER_AT` (`DM_CUTOVER_PENDING`), and takes
 * only what the worker hands over: the worker answers the rest itself. The
 * built-in is left on or off as the org set it.
 *
 * Done when any conversation trigger of the org already names the
 * connection (an automation an earlier release made, Dex's, or a person's),
 * so a repeat call adds nothing. Checked under a lock on the org and
 * connection, so concurrent calls add one: two would each take every
 * hand-over.
 */
export async function ensureDmAutomation(
  db: Kysely<Database>,
  input: {
    organizationId: string;
    dexId: string;
    connectionId: string;
    account: ChannelAccountRef;
  },
): Promise<"added" | "present" | "skipped"> {
  const chat = dmConversationId(input.account);
  if (!chat) return "skipped";
  const origin = await db
    .selectFrom("channels.connections as v")
    .innerJoin("channels.connections as o", "o.id", "v.virtual_origin_id")
    .select("o.external_id")
    .where("v.id", "=", input.connectionId)
    .where("v.organization_id", "=", input.organizationId)
    .executeTakeFirst();
  if (!origin) return "skipped";

  const add = async (trx: Kysely<Database>) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`dm-automation:${input.organizationId}:${input.connectionId}`})::bigint)`.execute(
      trx,
    );
    const named = await trx
      .selectFrom("automation_triggers as t")
      .innerJoin("automations as a", "a.id", "t.automation_id")
      .select("t.params")
      .where("a.organization_id", "=", input.organizationId)
      .where("t.type", "=", CHANNEL_TRIGGER)
      .where("t.event_type", "in", [...CONVERSATIONAL_EVENT_TYPES])
      .where("t.connection_id", "=", input.connectionId)
      .execute();
    if (named.some((t) => conversationOn(t.params))) {
      return "present" as const;
    }
    const dex = await ensureDexAutomation(trx, {
      organizationId: input.organizationId,
      dexId: input.dexId,
    });
    if (!dex) throw new Error("Dex's automation was not created.");
    const trigger = await createAutomationsStorage(trx).addTrigger({
      automation_id: dex,
      type: CHANNEL_TRIGGER,
      connection_id: input.connectionId,
      // A WhatsApp chat: its worker's message event.
      event_type: MESSAGE_EVENT.type,
      params: JSON.stringify({
        conversation: true,
        conversation_ids: [chat],
        thread_id: dmThreadId({
          bot: origin.external_id,
          phone: input.account.accountId,
          chat,
          organizationId: input.organizationId,
        }),
        segmentation: { idle_gap_s: null },
        // A founder taps through buttons fast; past it, messages are dropped.
        per_conversation_per_minute: 30,
      }),
    });
    // Also after the cutover: were the date put off again, or a pod still on
    // an earlier one, it takes nothing beside the worker's own answer.
    await sql`UPDATE automation_triggers SET created_at = ${DM_CUTOVER_PENDING}
      WHERE id = ${trigger.id}`.execute(trx);
    return "added" as const;
  };
  // A migration already runs in one, and Kysely nests none.
  return db.isTransaction ? add(db) : db.transaction().execute(add);
}

/** A founder's morning: 9:00 in Brasília, every day. */
const MORNING_CRON = "0 12 * * *";

/** What the morning's run is told, after the chat's own instructions. */
const morningNote = (chat: string) =>
  `[daily] Prepare a melhoria de hoje para o site da ficha do founder (dex/ficha.md) e entregue com daily_ready (chat ${chat}). Não use send_message, bot_say nem react_message: o founder só recebe o que vai pelo daily_ready. Se a ficha não tem site, não faça nada. Se o founder pediu para não receber mais a mensagem da manhã, pause esta automação (AUTOMATION_UPDATE com active false) e não faça nada.`;

/**
 * A founder's morning message, as a recurring channel follow-up of Dex's in
 * their org (src/tools/channels/dbos-follow-ups.ts): every day at 9:00 in
 * Brasília a run with the chat's instructions prepares the day's
 * improvement and sends it with daily_ready, which refuses it while the
 * founder has been silent a week. Made once with the chat's automation: deleted or
 * paused (the founder asked to stop), it stays so.
 */
export async function ensureMorningFollowUp(
  db: Kysely<Database>,
  input: {
    organizationId: string;
    dexId: string;
    connectionId: string;
    account: ChannelAccountRef;
  },
): Promise<"added" | "present" | "skipped"> {
  const chat = dmConversationId(input.account);
  // A simulated founder (5500…, the worker's src/phone.ts): each morning
  // would be a run for nobody.
  if (!chat || /^5500\d{8,9}@/.test(chat)) return "skipped";
  const present = await db
    .selectFrom("channel_follow_ups")
    .select("id")
    .where("organization_id", "=", input.organizationId)
    .where("connection_id", "=", input.connectionId)
    .where("conversation_id", "=", chat)
    .where("cron", "is not", null)
    .executeTakeFirst();
  if (present) return "present";
  const automation = await createAutomationsStorage(db).create({
    organization_id: input.organizationId,
    name: "Melhoria da manhã (9h)",
    active: true,
    created_by: input.dexId,
    messages: JSON.stringify([
      dmSystemMessage(input.connectionId, chat, onlyToolsSpeak),
      ...normalizeMessages(
        followUpInstruction({
          note: morningNote(chat),
          scheduledAt: new Date().toISOString(),
          when: `every day at 9:00 in Brasília (\`${MORNING_CRON}\`, UTC)`,
          connectionId: input.connectionId,
          conversationId: chat,
        }),
      ),
    ]),
    models: JSON.stringify({ tier: "smart" }),
    virtual_mcp_id: getDecopilotId(input.organizationId),
  });
  await db
    .insertInto("channel_follow_ups")
    .values({
      id: generatePrefixedId("chfu"),
      organization_id: input.organizationId,
      automation_id: automation.id,
      connection_id: input.connectionId,
      conversation_id: chat,
      fire_at: new Cron(MORNING_CRON, { timezone: "UTC" }).nextRun()!,
      cron: MORNING_CRON,
    })
    .execute();
  return "added";
}

/**
 * Whether a run is one of the two that answer a founder in their direct chat
 * as Dex: a turn of Dex's DM automation (`ensureDmAutomation`), or the
 * chat's morning follow-up (`ensureMorningFollowUp`). Decided from what no
 * webhook or edit sets: who the run acts as and who made its automation, the
 * trigger that started it, and the channel, a virtual one of Dex's over the
 * deployment's number. Never from the run's metadata, nor an automation's
 * name or messages.
 *
 * The morning one is the chat's first recurring follow-up, at MORNING_CRON:
 * any other Dex schedules there (`CHANNELS_FOLLOW_UP_SCHEDULE`) comes after.
 */
export async function isDexDmRun(
  db: Kysely<Database>,
  run: {
    organizationId: string;
    /** Who the run acts as. */
    userId: string;
    /** The trigger that started it. */
    triggerId: string | undefined;
    /** Its thread's automation (`AUTOMATION_THREAD_KEY`). */
    automationId: string | undefined;
  },
): Promise<boolean> {
  const { organizationId, userId, triggerId, automationId } = run;
  const source = dmSourceConnectionId();
  if (!source || (!triggerId && !automationId)) return false;
  const dexId = await dexUserId(db);
  if (!dexId || userId !== dexId) return false;

  let connectionId: string | undefined;
  if (triggerId) {
    const trigger = await db
      .selectFrom("automation_triggers as t")
      .innerJoin("automations as a", "a.id", "t.automation_id")
      .select([
        "a.created_by",
        "t.type",
        "t.connection_id",
        "t.event_type",
        "t.params",
      ])
      .where("t.id", "=", triggerId)
      .where("a.organization_id", "=", organizationId)
      .executeTakeFirst();
    // Null for any trigger but a message one.
    const config = trigger
      ? conversationTriggerConfig(trigger, CONVERSATIONAL_EVENT_TYPES)
      : null;
    if (!trigger || !isDexDmTrigger(trigger.created_by, config, dexId)) {
      return false;
    }
    connectionId = config?.connection_ids?.[0];
  } else {
    const morning = await db
      .selectFrom("channel_follow_ups as f")
      .innerJoin("automations as a", "a.id", "f.automation_id")
      .select("f.connection_id")
      .where("f.automation_id", "=", automationId!)
      .where("f.organization_id", "=", organizationId)
      .where("a.created_by", "=", dexId)
      .where("f.cron", "=", MORNING_CRON)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("channel_follow_ups as e")
              .select("e.id")
              .whereRef("e.organization_id", "=", "f.organization_id")
              .whereRef("e.connection_id", "=", "f.connection_id")
              .whereRef("e.conversation_id", "=", "f.conversation_id")
              .where("e.cron", "is not", null)
              .whereRef("e.created_at", "<", "f.created_at"),
          ),
        ),
      )
      .executeTakeFirst();
    connectionId = morning?.connection_id;
  }
  if (!connectionId) return false;
  const channel = await db
    .selectFrom("channels.connections")
    .select("id")
    .where("id", "=", connectionId)
    .where("organization_id", "=", organizationId)
    .where("virtual_origin_id", "=", source)
    .where("created_by", "=", dexId)
    .executeTakeFirst();
  return !!channel;
}

/** The founder's chat a turn of Dex's DM automation answers. */
interface DmChat {
  organizationId: string;
  connectionId: string;
  conversationId: string;
}

/** The chat a thread of Dex's DM automation (`isDexDmTrigger`) answers, and
 *  the trigger its turns are claimed under. Null for any other. */
export async function dexDmChat(
  db: Kysely<Database>,
  dexId: string,
  threadId: string,
): Promise<{ triggerId: string; to: DmChat } | null> {
  const { rows } = await sql<{
    trigger_id: string;
    organization_id: string;
    created_by: string;
    connection_id: string;
    conversation_id: string;
    type: string;
    trigger_connection_id: string | null;
    event_type: string | null;
    params: string | null;
  }>`
    SELECT s.trigger_id, a.organization_id, a.created_by, s.connection_id,
      s.conversation_id, t.type, t.connection_id AS trigger_connection_id,
      t.event_type, t.params
    FROM channel_segments s
    JOIN automations a ON a.id = s.automation_id
    JOIN automation_triggers t ON t.id = s.trigger_id
    WHERE s.thread_id = ${threadId}
      AND a.created_by = ${dexId}
  `.execute(db);
  const row = rows.find((r) =>
    isDexDmTrigger(
      r.created_by,
      conversationTriggerConfig(
        { ...r, connection_id: r.trigger_connection_id },
        CONVERSATIONAL_EVENT_TYPES,
      ),
      dexId,
    ),
  );
  return row
    ? {
        triggerId: row.trigger_id,
        to: {
          organizationId: row.organization_id,
          connectionId: row.connection_id,
          conversationId: row.conversation_id,
        },
      }
    : null;
}
