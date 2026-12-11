/**
 * What Studio lets a caller ask of a channel worker. A worker's MCP trusts
 * Studio's token for every account it holds and knows no organization, so
 * Studio decides here: each worker tool it runs is listed with the argument
 * that names the account (Studio fills it from the connection, whatever the
 * caller sent), the argument that names a conversation (checked against the
 * connection's own), and the closed list of what else a caller may set.
 * A tool that isn't listed doesn't run, so a new worker tool starts closed.
 */

import {
  HOME_MOUNT_PATH,
  SANDBOX_ORG_ROOT,
} from "@decocms/shared/organization/home-mount";

export type ActionScope = "channels:send" | "channels:manage";

/**
 * A file the caller names by its path in its own organization's files:
 * Studio reads it and fills the worker's arguments (`send-file.ts`). The
 * path never reaches the worker, and a caller can't send the bytes itself.
 */
export interface FileArg {
  /** The argument naming the file. */
  path: string;
  /** The worker's argument for the bytes, in base64. */
  data: string;
  /** The worker's argument for their type. */
  type: string;
  /** The types the worker sends, as told from the bytes. */
  types: readonly string[];
  /** `types` as an error names them. */
  kinds: string;
  /** The largest file the worker takes, measured as it measures the base64. */
  maxBytes: number;
}

export interface ActionSpec {
  scope: ActionScope;
  /** The argument Studio fills with the connection's account id. */
  account?: string;
  /**
   * The argument naming a conversation, which must be one the connection
   * holds. `replyTo` optionally names a message of it to answer; `message`
   * names the message of it the action is about, and must be given. `shape`
   * leaves out ids the worker would send through some other account;
   * `shapeOn` lets more through on an account of the hub's kind it names.
   */
  conversation?: {
    arg: string;
    replyTo?: string;
    message?: string;
    shape?: RegExp;
    shapeOn?: Record<string, RegExp>;
  };
  /**
   * The argument naming a queued message, which must be one the account
   * queued: Studio asks the source's `list_outbox` first.
   */
  outbox?: string;
  /**
   * The argument listing conversations to pick (`[{ <key>, … }]`), each of
   * which must be one the account already has: Studio asks the worker's
   * pickers (`from`) first. A worker that stores what it is given would
   * otherwise take any id, and the hub copy then brings that conversation's
   * history into the organization.
   */
  picks?: {
    arg: string;
    key: string;
    from: readonly { tool: string; list: string; key: string }[];
  };
  /** A file the caller may name by path; its worker arguments stay Studio's. */
  file?: FileArg;
  /** What else a caller may set. */
  args: readonly string[];
  /**
   * What a share key (or a virtual connection that stores one) may set
   * besides the conversation and its message; absent: not for keys.
   */
  share?: readonly string[];
  /** The result's list and the field naming each row's account: others are dropped. */
  rows?: { list: string; account: string };
  /** Result fields that name other accounts, removed wherever they appear. */
  omit?: readonly string[];
  /**
   * It chooses what the account ingests. On an account that is one person's
   * own login (`personalAccount`), only the person who connected it runs it:
   * the organization's admins list what it holds but don't pick for them.
   */
  personal?: true;
}

/** Why a worker tool stays closed. */
const CLOSED = {
  creates:
    "it creates or claims an account at the worker, and the worker can't yet bind that to a connection",
  deployment: "it acts on the whole worker, not on one account",
  reads_all:
    "it answers with every account's data; read the organization's own copy with the CHANNELS_* read tools",
  unbound:
    "the worker doesn't tie what it names to an account Studio can check",
} as const;

type ClosedReason = keyof typeof CLOSED;

type Inventory = Record<string, ActionSpec | ClosedReason>;

const closed = (reason: ClosedReason, tools: readonly string[]): Inventory =>
  Object.fromEntries(tools.map((tool) => [tool, reason]));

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

/** `spec`, run only by whoever connected a person's own account. */
const personal = (spec: ActionSpec): ActionSpec => ({
  ...spec,
  personal: true,
});

/**
 * The hub's kinds for an account that isn't one person's own login: a bot,
 * a WhatsApp Cloud API business number. Any other kind (`indexer`, or none
 * known yet) is a person's own Google or Microsoft account or paired phone.
 */
const SHARED_KINDS: readonly string[] = ["bot", "cloud"];

/** Whether an account of the hub's `kind` is one person's own login. */
export function personalAccount(kind: string | null): boolean {
  return kind === null || !SHARED_KINDS.includes(kind);
}

/**
 * Whether only the person who connected the account runs `spec` there: it
 * chooses what the account ingests, and the account is a person's own.
 */
export function ownerOnly(spec: ActionSpec, kind: string | null): boolean {
  return spec.personal === true && personalAccount(kind);
}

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
 * with it. The account id is the one the hub mirrors as the connection's
 * `external_id`: a WhatsApp number's id, a Discord bot's, a Slack
 * installation's, a Google or Microsoft account's.
 */
const INVENTORY: Record<string, Inventory> = {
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
      args: ["text", "source"],
      share: ["text"],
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
    forget_bot_chat: manage("account", ["chat", "confirm"]),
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
  // Native (`native/jira.ts`): no actions yet, so nothing runs.
  jira: {},
};

function entryOf(source: string, tool: string) {
  const tools = Object.hasOwn(INVENTORY, source)
    ? INVENTORY[source]
    : undefined;
  return tools && Object.hasOwn(tools, tool) ? tools[tool] : undefined;
}

/** The spec of a tool Studio runs on `source`, or the refusal. */
export function actionOf(source: string, tool: string): ActionSpec {
  const entry = entryOf(source, tool);
  if (entry === undefined) {
    throw new Error(
      `'${tool}' isn't an action Studio runs on ${source}: see CHANNELS_ACTION_LIST.`,
    );
  }
  if (typeof entry === "string") {
    throw new Error(`'${tool}' is closed on ${source}: ${CLOSED[entry]}.`);
  }
  return entry;
}

/** For each source whose `tool` names a conversation, the argument naming it. */
export function conversationArgs(
  tool: string,
): { source: string; arg: string }[] {
  return Object.keys(INVENTORY).flatMap((source) => {
    const entry = entryOf(source, tool);
    return typeof entry === "object" && entry.conversation
      ? [{ source, arg: entry.conversation.arg }]
      : [];
  });
}

/**
 * The conversation `args` names for `tool`, once for each source whose
 * argument it sets: what finds the connection when the caller names none.
 * Nothing is checked here; the send that follows checks it all.
 */
export function conversationsNamed(
  tool: string,
  args: Record<string, unknown>,
): { source: string; conversationId: string }[] {
  return conversationArgs(tool).flatMap(({ source, arg }) => {
    const value = args[arg];
    return typeof value === "string" && value.length > 0
      ? [{ source, conversationId: value }]
      : [];
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Fields only Studio or a worker's gate writes; a caller's are dropped. */
const STAMPED = [
  "_viewer",
  "_org",
  "_member",
  "_owner",
  "_access",
  "_sender",
  "_scope",
  "_on_behalf_of",
];

/** What a caller may set on `spec`, the account aside. */
function settable(spec: ActionSpec, share: boolean): string[] {
  const args = share ? (spec.share ?? []) : spec.args;
  return [
    ...(spec.conversation ? [spec.conversation.arg] : []),
    ...(spec.conversation?.replyTo ? [spec.conversation.replyTo] : []),
    ...(spec.conversation?.message ? [spec.conversation.message] : []),
    ...(spec.outbox ? [spec.outbox] : []),
    ...(spec.picks ? [spec.picks.arg] : []),
    ...args,
    ...(spec.file ? [spec.file.path] : []),
  ];
}

export interface BoundAction {
  spec: ActionSpec;
  /** The worker's arguments: the account is the connection's. */
  arguments: Record<string, unknown>;
  /** The conversation to verify, as `channels.conversations` names it. */
  conversationId: string | null;
  /** A message of that conversation, when the action answers or names one. */
  messageId: string | null;
  /** The queued message to verify as the account's. */
  outboxId: number | null;
  /** The conversations picked, to verify as the account's. */
  picks: string[] | null;
  /** The file `spec.file` names, to read for the worker (`withSentFile`). */
  filePath: string | null;
}

/** Whether a share key, or a virtual connection that stores one, runs `tool`. */
function shareable(source: string, tool: string): boolean {
  const entry = entryOf(source, tool);
  return typeof entry === "object" && entry.share !== undefined;
}

/**
 * `tool`'s arguments for the worker, bound to the connection's `account`.
 * Whatever the caller sent for the account is overwritten, and an argument
 * outside the tool's list is refused. A share key (`share`) runs only the
 * tools with a `share` list (sending into one conversation it reads) and may
 * not even name the account.
 */
export function bindAction(
  source: string,
  tool: string,
  args: Record<string, unknown>,
  account: string,
  {
    share = false,
    who = "A shared channels key",
    kind = null,
  }: {
    share?: boolean;
    /** Who a share refusal names: a key, or the channel that stores one. */
    who?: string;
    /** The account's kind at the hub (`ActionTarget.kind`). */
    kind?: string | null;
  } = {},
): BoundAction {
  if (share && !shareable(source, tool)) {
    throw new Error(
      tool === "send_message"
        ? `${who} can't send through ${source}.`
        : `${who} can only send into a conversation it reads, not run '${tool}'.`,
    );
  }
  const spec = actionOf(source, tool);
  const file = spec.file;
  if (
    file &&
    (args[file.data] !== undefined || args[file.type] !== undefined)
  ) {
    throw new Error(
      `Studio doesn't take '${file.data}' in base64: save the file in the organization's home folder and pass its path as '${file.path}'.`,
    );
  }
  const allowed = settable(spec, share);
  const ignored = share ? [] : [...STAMPED, spec.account];
  const extra = Object.keys(args).filter(
    (key) => !allowed.includes(key) && !ignored.includes(key),
  );
  if (extra.length > 0) {
    const names = extra.map((k) => `'${k}'`).join(", ");
    throw new Error(
      share
        ? `${who} can't set ${names}: only ${allowed.join(", ")}.`
        : `'${tool}' doesn't take ${names} through Studio: only ${allowed.join(", ") || "no arguments"}.`,
    );
  }
  const forward: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key !== spec.file?.path && args[key] !== undefined) {
      forward[key] = args[key];
    }
  }
  if (spec.account) forward[spec.account] = account;

  let filePath: string | null = null;
  if (file && args[file.path] !== undefined) {
    const named = args[file.path];
    if (typeof named !== "string" || named.length === 0) {
      throw new Error(`'${file.path}' must be a file's path.`);
    }
    filePath = named;
  }

  let conversationId: string | null = null;
  let messageId: string | null = null;
  if (spec.conversation) {
    const {
      arg,
      replyTo: replyArg,
      message: messageArg,
      shape,
      shapeOn,
    } = spec.conversation;
    const named = forward[arg];
    if (typeof named !== "string" || named.length === 0) {
      throw new Error(`'${arg}' must name the conversation.`);
    }
    const alsoOn = kind && shapeOn ? shapeOn[kind] : undefined;
    if (shape && !shape.test(named) && !alsoOn?.test(named)) {
      throw new Error(
        `'${tool}' through Studio doesn't reach '${arg}' of that kind.`,
      );
    }
    conversationId = named;
    const idArg = messageArg ?? replyArg;
    const id = idArg ? forward[idArg] : undefined;
    if (id !== undefined || messageArg) {
      if (typeof id !== "string" || !id) {
        throw new Error(`'${idArg}' must be a message id.`);
      }
      messageId = id;
    }
  }
  let outboxId: number | null = null;
  if (spec.outbox) {
    const id = forward[spec.outbox];
    if (typeof id !== "number" || !Number.isInteger(id)) {
      throw new Error(`'${spec.outbox}' must be a queued message's id.`);
    }
    outboxId = id;
  }
  let picks: string[] | null = null;
  if (spec.picks) {
    const { arg, key } = spec.picks;
    const list = forward[arg];
    if (list !== undefined) {
      if (
        !Array.isArray(list) ||
        !list.every((item) => isRecord(item) && typeof item[key] === "string")
      ) {
        throw new Error(`'${arg}' must list items with a '${key}'.`);
      }
      picks = [...new Set(list.map((item) => String(item[key])))];
    }
  }
  return {
    spec,
    arguments: forward,
    conversationId,
    messageId,
    outboxId,
    picks,
    filePath,
  };
}

const NOT_UNDERSTOOD = "The channel worker's answer wasn't understood.";

/** The rows of `source`'s outbox that `account` queued, from its `list_outbox`. */
export function outboxLookup(
  source: string,
  account: string,
  id: number,
): {
  arguments: Record<string, unknown>;
  holds: (result: unknown) => boolean;
} {
  const entry = entryOf(source, "list_outbox");
  if (
    typeof entry !== "object" ||
    !entry.account ||
    !entry.rows ||
    !entry.args.includes("id")
  ) {
    throw new Error(`${source}'s queue can't be checked for one message.`);
  }
  const { rows } = entry;
  return {
    arguments: { [entry.account]: account, id, limit: 1 },
    holds: (result) => {
      const list = isRecord(result) ? result[rows.list] : undefined;
      return (
        Array.isArray(list) &&
        list.some(
          (row) =>
            isRecord(row) && row.id === id && row[rows.account] === account,
        )
      );
    },
  };
}

/**
 * The worker calls that list what `account` can pick for `spec`, and how to
 * read the ids out of their answers. An answer that isn't understood lists
 * nothing, so every pick is refused.
 */
export function picksLookup(
  source: string,
  spec: ActionSpec,
  account: string,
): {
  tool: string;
  arguments: Record<string, unknown>;
  ids: (result: unknown) => string[];
}[] {
  if (!spec.picks) return [];
  return spec.picks.from.map(({ tool, list, key }) => {
    const entry = entryOf(source, tool);
    if (typeof entry !== "object" || !entry.account) {
      throw new Error(`${source}'s '${tool}' can't list one account's picks.`);
    }
    return {
      tool,
      arguments: { [entry.account]: account },
      ids: (result) => {
        const rows = isRecord(result) ? result[list] : undefined;
        return Array.isArray(rows)
          ? rows.flatMap((row) =>
              isRecord(row) && typeof row[key] === "string" ? [row[key]] : [],
            )
          : [];
      },
    };
  });
}

function without(value: unknown, fields: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((v) => without(v, fields));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !fields.includes(key))
      .map(([key, v]) => [key, without(v, fields)]),
  );
}

/**
 * A worker's answer as the connection's caller may see it: rows of another
 * account are dropped and fields naming other accounts removed. An answer
 * whose rows can't be told apart is refused, never passed on whole.
 */
export function boundResult(
  spec: ActionSpec,
  result: unknown,
  account: string,
): unknown {
  let out = result;
  if (spec.rows) {
    const { list, account: field } = spec.rows;
    if (!isRecord(out) || !Array.isArray(out[list])) {
      throw new Error(NOT_UNDERSTOOD);
    }
    out = {
      ...out,
      [list]: out[list].filter(
        (row) => isRecord(row) && row[field] === account,
      ),
    };
  }
  return spec.omit ? without(out, spec.omit) : out;
}

/** How a tool's listed schema describes `file`'s path. */
function filePathSchema(file: FileArg) {
  return {
    type: "string",
    description: `The file to send: ${file.kinds} of at most ${file.maxBytes / (1024 * 1024)} MB in the organization's home folder, as '${SANDBOX_ORG_ROOT}/${HOME_MOUNT_PATH}/<path>' or <path> inside it. Studio reads it as you and sends its bytes.`,
  };
}

/**
 * A worker tool's description, with how Studio takes its file: the worker
 * describes the base64 it is handed, which a caller can't send here.
 */
function listedDescription(
  description: string | undefined,
  file: FileArg | undefined,
): string | null {
  if (!file) return description ?? null;
  const note = `Through Studio, send ${file.kinds} by its path in the organization's home folder as '${file.path}'; '${file.data}' in base64 isn't taken.`;
  return description ? `${description} ${note}` : note;
}

/** A tool's input schema with only what a caller may set. */
function listedSchema(
  schema: unknown,
  allowed: string[],
  file: FileArg | undefined,
): unknown {
  if (!isRecord(schema) || !isRecord(schema.properties)) return schema ?? null;
  return {
    ...schema,
    properties: {
      ...Object.fromEntries(
        Object.entries(schema.properties).filter(([key]) =>
          allowed.includes(key),
        ),
      ),
      // Only while the worker still takes the bytes it stands for.
      ...(file &&
      allowed.includes(file.path) &&
      Object.hasOwn(schema.properties, file.data)
        ? { [file.path]: filePathSchema(file) }
        : {}),
    },
    ...(Array.isArray(schema.required)
      ? { required: schema.required.filter((key) => allowed.includes(key)) }
      : {}),
  };
}

/**
 * Of a worker's tools, the actions Studio runs, as a caller sets them. For a
 * share key (`share`), only what it runs, with only what it may set. `kind`
 * is the account's at the hub: on a person's own account, `owner_only` marks
 * what only the person who connected it runs.
 */
export function listedActions(
  source: string,
  tools: { name: string; description?: string; inputSchema?: unknown }[],
  {
    share = false,
    kind = null,
  }: { share?: boolean; kind?: string | null } = {},
) {
  return tools.flatMap((tool) => {
    const spec = entryOf(source, tool.name);
    if (typeof spec !== "object") return [];
    if (share && !spec.share) return [];
    return [
      {
        name: tool.name,
        description: listedDescription(tool.description, spec.file),
        scope: spec.scope,
        owner_only: ownerOnly(spec, kind),
        input_schema: listedSchema(
          tool.inputSchema,
          settable(spec, share),
          spec.file,
        ),
      },
    ];
  });
}

/** What a share key learns of a send: its outcome, never the sending account. */
export function shareSendResult(result: unknown): Record<string, unknown> {
  if (typeof result !== "object" || result === null) return {};
  const { id, status, eta_seconds, ok }: Record<string, unknown> = {
    ...result,
  };
  return {
    ...(typeof id === "number" || typeof id === "string" ? { id } : {}),
    ...(typeof status === "string" ? { status } : {}),
    ...(typeof eta_seconds === "number" ? { eta_seconds } : {}),
    ...(typeof ok === "boolean" ? { ok } : {}),
  };
}

/** Every inventoried tool with Studio's decision, for tests and reports. */
export function inventory(): {
  source: string;
  tool: string;
  decision: ActionSpec | ClosedReason;
}[] {
  return Object.entries(INVENTORY).flatMap(([source, tools]) =>
    Object.entries(tools).map(([tool, decision]) => ({
      source,
      tool,
      decision,
    })),
  );
}
