/**
 * What Studio lets a caller ask of a channel. A worker's MCP trusts Studio's
 * token for every account it holds and knows no organization, so Studio
 * decides here, from the inventory each provider declares (`actions`): each
 * tool it runs is listed with the argument that names the account (Studio
 * fills it from the connection, whatever the caller sent), the argument that
 * names a conversation (checked against the connection's own), and the
 * closed list of what else a caller may set. A tool that isn't listed
 * doesn't run, so a new worker tool starts closed.
 */

import {
  HOME_MOUNT_PATH,
  SANDBOX_ORG_ROOT,
} from "@decocms/shared/organization/home-mount";
import { CHANNEL_SOURCES, providerOf } from "./provider";

/**
 * What running an action takes. `channels:read` is a live read at the
 * source (a Jira issue's transitions, a search); it runs for whoever runs
 * `channels:send` actions, so it opens nothing new. Unrelated to the
 * `channels:read` tool capability, whose name it only shares.
 */
export type ActionScope = "channels:send" | "channels:read" | "channels:manage";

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
   * `root` is the shape of a thread's root message id: the message named
   * must be one.
   */
  conversation?: {
    arg: string;
    replyTo?: string;
    message?: string;
    shape?: RegExp;
    shapeOn?: Record<string, RegExp>;
    root?: RegExp;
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
  /**
   * Run only from a virtual connection (a channel added with a key), never
   * by a member nor with the key alone. The key's scope is the whole
   * authorization: the conversation must be one the key reads, and the
   * worker takes who acts from it. No organization is sent.
   */
  virtualOnly?: true;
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

export type ClosedReason = keyof typeof CLOSED;

/** A provider's tools: the spec of each one Studio runs, or why it's closed. */
export type ActionInventory = Record<string, ActionSpec | ClosedReason>;

/**
 * The hub's kinds for an account that isn't one person's own login: a bot,
 * a WhatsApp Cloud API business number. Any other kind (`indexer`, or none
 * known yet) is a person's own Google or Microsoft account or paired phone.
 * A native source's account is the organization's own credential: `bot`
 * (`createNativeConnection`).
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

function entryOf(source: string, tool: string) {
  const tools = providerOf(source).actions;
  return Object.hasOwn(tools, tool) ? tools[tool] : undefined;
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
  return CHANNEL_SOURCES.flatMap((source) => {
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
  if (spec.virtualOnly && !share) {
    throw new Error(
      `'${tool}' runs only from a channel added in the organization whose conversation it is.`,
    );
  }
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
      root,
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
      if (root && !root.test(id)) {
        throw new Error(`'${idArg}' must name a thread's root message.`);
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
    virtual = false,
  }: {
    share?: boolean;
    kind?: string | null;
    /** A virtual connection's list: the only one with `virtualOnly` tools. */
    virtual?: boolean;
  } = {},
) {
  return tools.flatMap((tool) => {
    const spec = entryOf(source, tool.name);
    if (typeof spec !== "object") return [];
    if (share && !spec.share) return [];
    if (spec.virtualOnly && !virtual) return [];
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
  const {
    id,
    status,
    eta_seconds,
    ok,
    repeat,
    thread,
    created,
    invites_left,
    link,
  }: Record<string, unknown> = { ...result };
  return {
    ...(typeof id === "number" || typeof id === "string" ? { id } : {}),
    ...(typeof status === "string" ? { status } : {}),
    ...(typeof eta_seconds === "number" ? { eta_seconds } : {}),
    ...(typeof ok === "boolean" ? { ok } : {}),
    // The line was already posted, by a send with the same `client_id`.
    ...(typeof repeat === "boolean" ? { repeat } : {}),
    // The thread to answer in (`open_thread`), and whether this call opened it.
    ...(typeof thread === "string" ? { thread } : {}),
    ...(typeof created === "boolean" ? { created } : {}),
    // How many invites the founder has left (`invite`); null: no limit.
    ...(typeof invites_left === "number" || invites_left === null
      ? { invites_left }
      : {}),
    // A preview's short link (`preview_link`), the worker's public /p/ page.
    ...(typeof link === "string" ? { link } : {}),
  };
}

/** Every inventoried tool with Studio's decision, for tests and reports. */
export function inventory(): {
  source: string;
  tool: string;
  decision: ActionSpec | ClosedReason;
}[] {
  return CHANNEL_SOURCES.flatMap((source) =>
    Object.entries(providerOf(source).actions).map(([tool, decision]) => ({
      source,
      tool,
      decision,
    })),
  );
}
