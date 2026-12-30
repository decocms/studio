/**
 * The inventory of each channel worker's tools (`workerProvider`'s
 * `actions`), read by `action-binding.ts`.
 */

import type { ChannelWorkerSource } from "@/settings";
import type {
  ActionInventory,
  ActionSpec,
  ClosedReason,
  FileArg,
} from "./action-binding";
import { SIMULATED_CHAT } from "./whatsapp-phone";

const closed = (
  reason: ClosedReason,
  tools: readonly string[],
): ActionInventory => Object.fromEntries(tools.map((tool) => [tool, reason]));

/** A setup action on one account: `arg` names it, `args` is what a caller sets. */
const manage = (
  arg: string,
  args: readonly string[] = [],
  omit?: readonly string[],
): ActionSpec => ({
  scope: "channels:manage",
  account: arg,
  args,
  ...(omit ? { omit } : {}),
});

/**
 * What the bot's agent does in a founder's DM on a Cloud API number
 * (`<digits>@s.whatsapp.net`), from the founder's organization: invite
 * someone, send the morning's improvement, stop or resume the mornings,
 * link to a preview of the founder's org.
 * Only from the DM's channel added with a key: the key reaches only that DM,
 * and the worker takes the founder from it. No organization is sent.
 */
const founderDm = (args: readonly string[]): ActionSpec => ({
  scope: "channels:send",
  account: "bot",
  // Never a group, and only a Cloud number's DM.
  conversation: {
    arg: "chat",
    shape: /(?!)/,
    shapeOn: { cloud: /^\d+@s\.whatsapp\.net$/ },
  },
  args,
  share: args,
  virtualOnly: true,
});

/** `spec`, run only by whoever connected a person's own account. */
const personal = (spec: ActionSpec): ActionSpec => ({
  ...spec,
  personal: true,
});

/** Tokens and webhooks: every worker has these, for the whole deployment. */
const ACCESS_TOOLS = [
  "list_tokens",
  "create_token",
  "revoke_token",
  "list_webhooks",
  "save_webhook",
  "set_webhook_active",
  "delete_webhook",
  "test_webhook",
  "api_reference",
];

/** A WhatsApp image, as the worker's `imageOf` checks it (≤ 5 MB). */
const WHATSAPP_IMAGE: FileArg = {
  path: "image_path",
  data: "image",
  type: "mimetype",
  types: ["image/jpeg", "image/png", "image/webp"],
  kinds: "a JPEG, PNG or WebP image",
  maxBytes: 5 * 1024 * 1024,
};

/**
 * Every tool of every worker (their `tools/index.ts`), and what Studio does
 * with it (`action-binding.ts`): each worker provider's `actions`. The account id is the one the hub mirrors as the connection's
 * `external_id`: a WhatsApp number's id, a Discord bot's, a Slack
 * installation's, a Google or Microsoft account's.
 */
export const WORKER_ACTIONS: Record<ChannelWorkerSource, ActionInventory> = {
  whatsapp: {
    send_message: {
      scope: "channels:send",
      account: "bot",
      // A customer chat (`<digits>@s.whatsapp.net`) goes out through the
      // first Cloud API number that talks to it: the worker ignores `bot`
      // there. So it is reached only on a Cloud number's connection, where
      // that is its own account unless the customer talks to two of the
      // deployment's Cloud numbers.
      conversation: {
        arg: "group_jid",
        replyTo: "reply_to",
        shape: /@g\.us$/,
        shapeOn: { cloud: /^\d+@s\.whatsapp\.net$/ },
      },
      // Discord's embed takes only a public URL and Slack only text: no
      // other worker sends a file's bytes.
      file: WHATSAPP_IMAGE,
      args: ["text", "source", "idempotency_key"],
      share: ["text", "idempotency_key"],
    },
    // The bot's agent: a short line right away, mid-task. The worker also
    // refuses a chat where nobody wrote to the account in the last day.
    bot_say: {
      scope: "channels:send",
      account: "bot",
      conversation: { arg: "chat", shape: /@g\.us$/ },
      args: ["text"],
      share: ["text"],
    },
    // An emoji on a message of the conversation (an empty one removes it).
    // `participant`, who wrote it, only completes the message's key inside
    // that same group.
    react_message: {
      scope: "channels:send",
      account: "bot",
      conversation: { arg: "chat", message: "message_id", shape: /@g\.us$/ },
      args: ["participant", "emoji"],
      share: ["participant", "emoji"],
    },
    invite: founderDm(["phone"]),
    daily_ready: founderDm(["image_url", "preview_url", "summary"]),
    daily_mute: founderDm(["muted"]),
    preview_link: founderDm(["preview_url"]),
    list_outbox: {
      scope: "channels:send",
      account: "account",
      args: ["status", "id", "limit", "cursor"],
      rows: { list: "items", account: "bot" },
    },
    cancel_message: { scope: "channels:send", outbox: "id", args: [] },
    get_number: manage("account", ["live"], ["duplicate"]),
    list_number_groups: manage("account", [], ["others"]),
    get_pairing: manage("account", [], ["duplicate"]),
    request_pairing_code: manage("account", ["phone"]),
    reconnect_number: manage("account", [], ["duplicate"]),
    restart_number: manage("account"),
    save_selection: personal({
      ...manage("account", ["finish"]),
      picks: {
        arg: "groups",
        key: "jid",
        from: [
          { tool: "list_number_groups", list: "groups", key: "jid" },
          { tool: "list_number_directs", list: "items", key: "jid" },
        ],
      },
    }),
    list_number_directs: manage("account"),
    get_selection_draft: manage("account"),
    save_selection_draft: personal(manage("account", ["groups"])),
    set_profile: manage("account", ["name", "about"]),
    set_profile_picture: manage("account", ["jpeg_base64"]),
    remove_profile_picture: manage("account"),
    resync_contacts: manage("account"),
    disconnect_number: manage("account", ["confirm"]),
    remove_number: manage("account", ["confirm", "force"]),
    set_bot_settings: manage("account", [
      "per_minute",
      "paused",
      "notify_discord",
      "answer_in_groups",
    ]),
    bot_leave_group: manage("account", ["group", "confirm"]),
    get_bot_stats: manage("account", ["days"]),
    // A read, but of the number's founders (phones, names, the bot's last
    // line to each): setup scope, and the worker still runs it only for the
    // number's owner or a super-admin.
    get_bot_funnel: manage("account", ["include_team"]),
    forget_bot_chat: manage("account", ["chat", "confirm"]),
    // Studio's own, not the worker's (`dm-restart.ts`). Never a person's chat.
    restart_chat: {
      ...manage("account"),
      conversation: { arg: "chat", shape: SIMULATED_CHAT },
    },
    point_cloud_webhook: manage("account", ["confirm"]),
    ...closed("creates", [
      "start_pairing",
      "pair_with_phone",
      "connect_cloud_number",
    ]),
    ...closed("deployment", [
      ...ACCESS_TOOLS,
      "update_person",
      "reindex_group",
      "block_group",
      "unblock_group",
      "refresh_avatars",
      "set_bot_org_key",
      "list_bot_org_keys",
      "report_bot_feedback",
    ]),
    ...closed("reads_all", [
      "get_overview",
      "list_groups",
      "list_group_messages",
      "search_messages",
      "list_people",
      "get_counts",
      "list_numbers",
      "list_bot_messages",
      "list_studio_destinations",
    ]),
    ...closed("unbound", [
      "add_bot_to_group",
      // The worker reads the permission request (`ref`) in, and resumes the
      // chat as, the organization it resolves for the group itself, not the
      // caller's: Studio can't make that the organization whose request it
      // checked, and every chat of a number shares one list of 50 watches.
      "wait_for",
      "bot_studio_link",
      "set_studio_destination",
      "remove_studio_destination",
      "push_media_backfill",
    ]),
  },
  discord: {
    send_message: {
      scope: "channels:send",
      account: "bot",
      // `user_id` (a DM) names no conversation Studio holds: not listed.
      conversation: { arg: "channel_id", replyTo: "reply_to" },
      args: ["text", "components", "embed", "source"],
      share: ["text"],
    },
    list_outbox: {
      scope: "channels:send",
      account: "bot",
      args: ["status", "id", "limit", "cursor"],
      rows: { list: "items", account: "bot" },
    },
    cancel_message: { scope: "channels:send", outbox: "id", args: [] },
    // `message_id` and `interaction_id` name a message by ids no bot is asked for.
    update_message: {
      scope: "channels:send",
      outbox: "outbox_id",
      args: ["text", "components"],
    },
    get_bot: manage("id"),
    disconnect_bot: manage("id"),
    retry_bot: manage("bot"),
    // `default_for_dm` rewrites every other bot's settings: not listed.
    set_bot_settings: manage("id", [
      "per_minute",
      "per_channel_per_minute",
      "paused",
      "dm_policy",
      "dm_allow",
      "status",
      "activity",
      "activities",
      "rotate_minutes",
      "auto_idle_when_paused",
      "embed_color",
      "embed_footer",
      "log_channel_id",
      "interactions_from",
      "studio_agent",
    ]),
    set_bot_profile: manage("bot", [
      "name",
      "avatar_base64",
      "banner_base64",
      "bio",
    ]),
    list_bot_channels: manage("bot", [], ["primary_bot", "selected_by"]),
    save_channel_selection: manage("bot", ["channels"]),
    set_bot_nickname: manage("bot", ["guild_id", "nick"]),
    list_guild_emojis: manage("bot", ["guild_id"]),
    list_bot_commands: manage("bot"),
    save_bot_command: manage("bot", [
      "guild_id",
      "rename_from",
      "name",
      "description",
      "options",
    ]),
    delete_bot_command: manage("bot", ["guild_id", "name"]),
    ...closed("creates", ["connect_bot"]),
    ...closed("deployment", [
      ...ACCESS_TOOLS,
      "set_person_email",
      "set_guild_settings",
      "block_channel",
      "unblock_channel",
      "list_blocked_channels",
      "list_my_discord_links",
      "disconnect_my_discord",
    ]),
    ...closed("reads_all", [
      "list_bots",
      "get_overview",
      "list_channels",
      "list_channel_messages",
      "list_people",
      "list_guilds",
      "search_messages",
    ]),
  },
  slack: {
    send_message: {
      scope: "channels:send",
      account: "installation",
      conversation: { arg: "conversation_id", replyTo: "thread" },
      args: ["text", "source"],
      share: ["text"],
    },
    list_outbox: {
      scope: "channels:send",
      account: "installation",
      args: ["limit"],
      rows: { list: "messages", account: "installation_id" },
    },
    disconnect_installation: manage("installation", ["confirm"]),
    set_auto_tick: manage("installation", ["types"]),
    list_installation_conversations: manage(
      "installation",
      ["refresh"],
      ["indexed_by_other"],
    ),
    join_conversation: manage("installation", ["channel"]),
    save_conversation_selection: manage("installation", ["conversation_ids"]),
    set_installation_settings: manage("installation", [
      "agent_id",
      "answer_in_channels",
      "per_minute",
      "index_all",
    ]),
    ...closed("creates", ["create_bot", "install_bot"]),
    ...closed("deployment", [
      ...ACCESS_TOOLS,
      "update_person",
      "block_conversation",
      "unblock_conversation",
      "list_blocked_conversations",
    ]),
    ...closed("reads_all", [
      "get_overview",
      "list_conversations",
      "list_conversation_messages",
      "search_messages",
      "list_people",
      "list_bots",
      "list_installations",
    ]),
    ...closed("unbound", [
      // Its outbox can't be asked for one message, so the owner can't be checked.
      "cancel_message",
      // A bot is installed in many workspaces, each its own connection.
      "get_bot_manifest",
      "save_bot_credentials",
      "set_bot_state",
      "update_bot",
      "refresh_bot_profile",
      "delete_bot",
      "authorize_studio",
      "revoke_studio",
      "link_my_slack",
      "confirm_slack_link",
      "list_my_slack_links",
      "unlink_my_slack",
    ]),
  },
  gchat: {
    disconnect_account: manage("account", ["confirm"]),
    set_auto_tick: personal(manage("account", ["types"])),
    list_account_spaces: manage("account", ["refresh"], ["indexed_by_other"]),
    save_space_selection: personal(manage("account", ["space_ids"])),
    // Which of the account's Google products (Chat, Gmail) it ingests.
    set_products: personal(manage("account", ["products"])),
    list_account_labels: manage("account", ["refresh"]),
    save_label_selection: personal(manage("account", ["label_ids"])),
    ...closed("creates", ["connect_account"]),
    ...closed("deployment", [
      ...ACCESS_TOOLS,
      "update_person",
      "block_space",
      "unblock_space",
      "list_blocked_spaces",
    ]),
    ...closed("reads_all", [
      "get_overview",
      "list_spaces",
      "list_space_messages",
      "search_messages",
      "list_people",
      "list_accounts",
      "list_mail_threads",
      "list_thread_messages",
    ]),
  },
  teams: {
    disconnect_account: manage("account", ["confirm"]),
    set_auto_tick: personal(manage("account", ["types"])),
    list_account_spaces: manage("account", ["refresh"], ["indexed_by_other"]),
    save_space_selection: personal(manage("account", ["space_ids"])),
    ...closed("creates", ["connect_account"]),
    ...closed("deployment", [
      ...ACCESS_TOOLS,
      "update_person",
      "block_space",
      "unblock_space",
      "list_blocked_spaces",
    ]),
    ...closed("reads_all", [
      "get_overview",
      "list_spaces",
      "list_space_messages",
      "search_messages",
      "list_people",
      "list_accounts",
    ]),
  },
  // One Grain token for the whole deployment: nothing here is one account's.
  grain: {
    ...closed("deployment", [
      ...ACCESS_TOOLS,
      "get_source_status",
      "retry_failures",
      "list_problem_calls",
      "retry_calls",
      "embed_now",
      "resync",
      "get_privacy",
      "set_privacy",
      "get_internal_domains",
      "set_internal_domains",
      "save_block",
      "delete_block",
    ]),
    ...closed("reads_all", [
      "search_calls",
      "list_calls",
      "get_call",
      "get_transcript",
      "list_action_items",
      "get_overview",
    ]),
  },
};
