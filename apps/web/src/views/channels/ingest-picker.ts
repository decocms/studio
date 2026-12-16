/**
 * What a channel connection's worker offers for choosing what it ingests,
 * read through CHANNELS_ACTION_CALL. Each source has its own picker tools
 * and answer shape; this turns them into one row shape for the panel and
 * the panel's choice back into the source's save arguments. Studio fills
 * the account argument from the connection, so none of these name it.
 */
import { z } from "zod";
import type { TranslationKey } from "@/i18n/use-t.ts";

/** How a row is labelled; `dm` and `group` are people's private chats. */
export type RowKind =
  | "space"
  | "channel"
  | "private"
  | "group"
  | "meeting"
  | "dm"
  | "voice"
  | "announcement"
  | "forum";

export interface PickerRow {
  id: string;
  name: string;
  kind: RowKind | null;
  /** Where it sits at its source: a Discord server and category. */
  place: string | null;
  ticked: boolean;
  /** Ingested through another connection of the same source. */
  indexedElsewhere: boolean;
  /** Members its source doesn't know as the workspace's own; null: not told. */
  externalMembers: number | null;
  members: number | null;
  lastActiveAt: string | null;
  /** False when the account can't read its history (Discord). */
  readable: boolean;
}

export interface AutoTickType {
  value: string;
  kind: RowKind;
}

export interface Picker {
  source: string;
  /** The tool listing the picker. */
  list: string;
  /** Whether `list` takes `refresh` (asks the source first). */
  refreshable: boolean;
  /** The tool saving the exact ticked set. */
  save: string;
  /** Whether rows say how many external members they have. */
  external: boolean;
  /** Kinds of new conversations ticked by themselves, when the source has it. */
  autoTick: readonly AutoTickType[] | null;
  /** The rows of a `list` answer; null when the answer isn't understood. */
  rows: (result: unknown) => PickerRow[] | null;
  saveArguments: (ids: readonly string[]) => Record<string, unknown>;
  /** How many backfills a `save` answer says it started, where it starts any. */
  backfills?: (result: unknown) => number;
  /** The panel's words where "conversations" isn't what the source lists. */
  copy?: {
    title: TranslationKey;
    description: TranslationKey;
    search: TranslationKey;
    empty: TranslationKey;
  };
}

/** The kinds that are people's own chats: once ticked, the org reads them. */
export const PRIVATE_KINDS: ReadonlySet<RowKind> = new Set(["dm", "group"]);

const iso = z.string().nullable().optional();

const SpaceRow = z.object({
  id: z.string(),
  name: z.string(),
  space_type: z.string().nullable().optional(),
  external_members: z.number().optional(),
  members: z.number().optional(),
  last_active_time: iso,
  ticked: z.boolean(),
  indexed: z.boolean().optional(),
  indexed_by_other: z.string().nullable().optional(),
});

const SlackRow = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string().nullable().optional(),
  external_members: z.number().optional(),
  members: z.number().optional(),
  last_message_at: iso,
  ticked: z.boolean(),
  indexed: z.boolean().optional(),
  indexed_by_other: z.string().nullable().optional(),
});

const DiscordGuilds = z.object({
  guilds: z.array(
    z.object({
      name: z.string(),
      channels: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          type: z.number().optional(),
          category_name: z.string().nullable().optional(),
          readable: z.boolean().optional(),
          selected: z.boolean(),
        }),
      ),
    }),
  ),
});

const kindOf = (
  kinds: Readonly<Record<string, RowKind>>,
  value: string | null | undefined,
): RowKind | null =>
  (value && Object.hasOwn(kinds, value) && kinds[value]) || null;

const SpaceList = z.object({ spaces: z.array(SpaceRow) });
const SlackList = z.object({ conversations: z.array(SlackRow) });

/**
 * Elsewhere: some account indexes it and it isn't this one. Studio removes
 * `indexed_by_other` from answers (it names another account), so `indexed`
 * alone tells it; the field still counts if a worker sends it.
 */
const elsewhere = (r: {
  ticked: boolean;
  indexed?: boolean;
  indexed_by_other?: string | null;
}) => !r.ticked && (r.indexed === true || !!r.indexed_by_other);

function spacesPicker(
  source: "gchat" | "teams",
  kinds: Record<string, RowKind>,
  autoTick: readonly AutoTickType[],
): Picker {
  return {
    source,
    list: "list_account_spaces",
    refreshable: true,
    save: "save_space_selection",
    external: true,
    autoTick,
    rows: (result) =>
      SpaceList.safeParse(result).data?.spaces.map((r) => ({
        id: r.id,
        name: r.name,
        kind: kindOf(kinds, r.space_type),
        place: null,
        ticked: r.ticked,
        indexedElsewhere: elsewhere(r),
        externalMembers: r.external_members ?? null,
        members: r.members ?? null,
        lastActiveAt: r.last_active_time ?? null,
        readable: true,
      })) ?? null,
    saveArguments: (ids) => ({ space_ids: [...new Set(ids)] }),
  };
}

const GCHAT = spacesPicker(
  "gchat",
  { SPACE: "space", GROUP_CHAT: "group", DIRECT_MESSAGE: "dm" },
  [
    { value: "SPACE", kind: "space" },
    { value: "GROUP_CHAT", kind: "group" },
    { value: "DIRECT_MESSAGE", kind: "dm" },
  ],
);

const TEAMS = spacesPicker(
  "teams",
  { group: "group", meeting: "meeting", oneOnOne: "dm" },
  [
    { value: "group", kind: "group" },
    { value: "meeting", kind: "meeting" },
    { value: "oneOnOne", kind: "dm" },
  ],
);

const SLACK_KINDS: Record<string, RowKind> = {
  public: "channel",
  private: "private",
  mpim: "group",
  im: "dm",
};

const SLACK: Picker = {
  source: "slack",
  list: "list_installation_conversations",
  refreshable: true,
  save: "save_conversation_selection",
  external: true,
  // The worker takes these three; DMs are never ticked by themselves.
  autoTick: [
    { value: "public", kind: "channel" },
    { value: "private", kind: "private" },
    { value: "mpim", kind: "group" },
  ],
  rows: (result) =>
    SlackList.safeParse(result).data?.conversations.map((r) => ({
      id: r.id,
      name: r.name,
      kind: kindOf(SLACK_KINDS, r.kind),
      place: null,
      ticked: r.ticked,
      indexedElsewhere: elsewhere(r),
      externalMembers: r.external_members ?? null,
      members: r.members ?? null,
      lastActiveAt: r.last_message_at ?? null,
      readable: true,
    })) ?? null,
  saveArguments: (ids) => ({ conversation_ids: [...new Set(ids)] }),
};

/** Discord's channel types (discord.com/developers/docs/resources/channel). */
const DISCORD_KINDS: Record<string, RowKind> = {
  0: "channel",
  2: "voice",
  5: "announcement",
  13: "voice",
  15: "forum",
  16: "forum",
};

const DISCORD: Picker = {
  source: "discord",
  list: "list_bot_channels",
  // Listed live from Discord on every call: no `refresh` argument.
  refreshable: false,
  save: "save_channel_selection",
  external: false,
  autoTick: null,
  rows: (result) => {
    const parsed = DiscordGuilds.safeParse(result);
    if (!parsed.success) return null;
    return parsed.data.guilds.flatMap((g) =>
      g.channels.map((c) => ({
        id: c.id,
        name: c.name,
        kind: kindOf(DISCORD_KINDS, String(c.type ?? 0)) ?? "channel",
        place: c.category_name ? `${g.name} · ${c.category_name}` : g.name,
        ticked: c.selected,
        // Studio removes the responsible bot from the answer.
        indexedElsewhere: false,
        externalMembers: null,
        members: null,
        lastActiveAt: null,
        readable: c.readable ?? true,
      })),
    );
  },
  saveArguments: (ids) => ({ channels: [...new Set(ids)] }),
};

const JiraBoards = z.object({
  boards: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      type: z.string().nullable().optional(),
      project_key: z.string().nullable().optional(),
      selected: z.boolean(),
    }),
  ),
});

const JiraSaved = z.object({ backfills: z.array(z.unknown()) });

/** Native (Studio runs it on the site's credential): boards, not chats. */
const JIRA: Picker = {
  source: "jira",
  list: "list_boards",
  refreshable: true,
  save: "save_board_selection",
  external: false,
  autoTick: null,
  rows: (result) =>
    JiraBoards.safeParse(result).data?.boards.map((b) => ({
      id: b.id,
      name: b.name,
      kind: null,
      place:
        [
          b.project_key,
          b.type ? b.type.charAt(0).toUpperCase() + b.type.slice(1) : null,
        ]
          .filter(Boolean)
          .join(" · ") || null,
      ticked: b.selected,
      indexedElsewhere: false,
      externalMembers: null,
      members: null,
      lastActiveAt: null,
      readable: true,
    })) ?? null,
  saveArguments: (ids) => ({ board_ids: [...new Set(ids)] }),
  backfills: (result) =>
    JiraSaved.safeParse(result).data?.backfills.length ?? 0,
  copy: {
    title: "channelsIngest.jira.title",
    description: "channelsIngest.jira.description",
    search: "channelsIngest.jira.search",
    empty: "channelsIngest.jira.empty",
  },
};

const PICKERS: readonly Picker[] = [GCHAT, TEAMS, SLACK, DISCORD, JIRA];

/** Sources the panel can offer a picker for (WhatsApp has its own flow). */
export const PICKER_SOURCES: ReadonlySet<string> = new Set(
  PICKERS.map((p) => p.source),
);

/**
 * The source's picker, when the connection's actions (CHANNELS_ACTION_LIST)
 * include both its list and its save. Auto-tick is offered only when
 * `set_auto_tick` is listed too.
 */
export function pickerOf(
  source: string,
  actions: readonly string[],
): Picker | null {
  const picker = PICKERS.find((p) => p.source === source);
  if (!picker || !actions.includes(picker.list)) return null;
  if (!actions.includes(picker.save)) return null;
  return actions.includes("set_auto_tick")
    ? picker
    : { ...picker, autoTick: null };
}

/** The ticked ids after the panel's changes, in the list's order. */
export function tickedIds(
  rows: readonly PickerRow[],
  changes: Readonly<Record<string, boolean>>,
): string[] {
  return rows.filter((r) => changes[r.id] ?? r.ticked).map((r) => r.id);
}

/** What saving `changes` does: rows it starts and rows it stops ingesting. */
export function changeSummary(
  rows: readonly PickerRow[],
  changes: Readonly<Record<string, boolean>>,
) {
  let added = 0;
  let removed = 0;
  for (const r of rows) {
    const next = changes[r.id];
    if (next === undefined || next === r.ticked) continue;
    if (next) added++;
    else removed++;
  }
  return { added, removed };
}

const AutoTickAnswer = z.object({ auto_tick: z.array(z.string()) });

/** The kinds `set_auto_tick` now ticks by themselves, as it answered. */
export function autoTickOf(result: unknown): string[] | null {
  return AutoTickAnswer.safeParse(result).data?.auto_tick ?? null;
}

/** Who connected the account, as CHANNELS_ACTION_LIST names them. */
export interface AccountOwner {
  email: string;
  name: string | null;
  you: boolean;
}

/**
 * Who changes the picker. `shared`: anyone with `channels:manage` (a bot's
 * account). `owner`: the caller, who connected this person's own account.
 * `locked`: someone else did (`owner`, null while Studio doesn't know who),
 * so the caller only sees what it ingests.
 */
export type PickerAccess =
  | { kind: "shared" }
  | { kind: "owner" }
  | { kind: "locked"; owner: string | null };

export function pickerAccess(
  picker: Pick<Picker, "save">,
  actions: readonly { name: string; owner_only: boolean }[],
  owner: AccountOwner | null,
): PickerAccess {
  const save = actions.find((a) => a.name === picker.save);
  if (!save?.owner_only) return { kind: "shared" };
  if (owner?.you) return { kind: "owner" };
  return { kind: "locked", owner: owner ? (owner.name ?? owner.email) : null };
}
