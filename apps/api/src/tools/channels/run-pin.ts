/**
 * The conversation a run started by a channel message is pinned to.
 *
 * A `channel_message` automation's turns run on the thread of a segment of
 * one conversation (`automations/channel-segment-pump.ts`), as the
 * automation's creator, on messages anyone in that conversation can write.
 * A run on such a thread reads and answers only that conversation: of the
 * channels tools it gets `CHANNELS_MESSAGE_LIST` and `CHANNELS_ACTION_SEND`,
 * each held to the conversation, and no other.
 *
 * The thread is what pins a run, never anything the run says: the segment
 * rows name the thread they deliver to. It is checked twice:
 * - in the decopilot harness, on the run's own tool calls before they leave
 *   (`guardChannelRunTools`), since its calls reach the channels tools over
 *   the self connection, where the run's thread is not known;
 * - in the channels tools, for a caller whose key is bound to such a thread
 *   (a sandbox run) or that runs in-process on one.
 *
 * Until per-run conversation scope lands for every run key, this is the
 * minimal equivalent for this path.
 */

import type { ToolSet } from "ai";
import type { Kysely } from "kysely";
import type { Database } from "@/storage/types";
import { bindAction } from "./action-binding";
import { CHANNEL_RUN_TOOLS, type ChannelRunTool } from "./run-pin-tools";

const isChannelRunTool = (name: string): name is ChannelRunTool =>
  (CHANNEL_RUN_TOOLS as readonly string[]).includes(name);

export const PINNED_REFUSAL =
  "A run started by a channel message reads and answers only its own conversation: use CHANNELS_MESSAGE_LIST and CHANNELS_ACTION_SEND on it.";

const NOT_ITS_CONVERSATION =
  "A run started by a channel message can't reach another conversation than its own.";

/** A conversation a run is pinned to, with what binding a send needs. */
export interface ChannelRunPin {
  connectionId: string;
  conversationId: string;
  /** The connection's source and account, for `bindAction`. */
  source: string;
  account: string;
  kind: string | null;
}

/** The conversations the thread's segments deliver from; none for a thread
 *  no `channel_message` segment delivers to. */
export async function channelRunPins(
  db: Kysely<Database>,
  organizationId: string,
  threadId: string,
): Promise<ChannelRunPin[]> {
  const rows = await db
    .selectFrom("channel_segments as s")
    .innerJoin("channels.connections as c", "c.id", "s.connection_id")
    .select([
      "s.connection_id",
      "s.conversation_id",
      "c.source",
      "c.external_id",
      "c.source_kind",
    ])
    .where("s.organization_id", "=", organizationId)
    .where("s.thread_id", "=", threadId)
    .execute();
  const pins = new Map<string, ChannelRunPin>();
  for (const row of rows) {
    pins.set(`${row.connection_id}\u0000${row.conversation_id}`, {
      connectionId: row.connection_id,
      conversationId: row.conversation_id,
      source: row.source,
      account: row.external_id,
      kind: row.source_kind ?? null,
    });
  }
  return [...pins.values()];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Hold one call of a pinned run to its conversation: the input to run (a
 * send without `connection_id` gets the pinned one), or the refusal.
 *
 * - `CHANNELS_MESSAGE_LIST` reads only a pinned conversation;
 * - `CHANNELS_ACTION_SEND` runs only an action that names a pinned
 *   conversation, on its connection, and takes no file from the
 *   organization's home folder (a file there is not the conversation's to
 *   see);
 * - every other channels tool is refused.
 */
export function checkChannelRunCall(
  pins: readonly ChannelRunPin[],
  tool: string,
  input: unknown,
): Record<string, unknown> {
  if (!isChannelRunTool(tool)) throw new Error(PINNED_REFUSAL);
  if (!isRecord(input)) throw new Error(NOT_ITS_CONVERSATION);
  if (tool === "CHANNELS_MESSAGE_LIST") {
    if (
      !pins.some(
        (p) =>
          p.connectionId === input.connection_id &&
          p.conversationId === input.conversation_id,
      )
    ) {
      throw new Error(NOT_ITS_CONVERSATION);
    }
    return input;
  }
  const connections = [...new Set(pins.map((p) => p.connectionId))];
  const connectionId =
    input.connection_id ??
    (connections.length === 1 ? connections[0] : undefined);
  const onConnection = pins.filter((p) => p.connectionId === connectionId);
  const [pin] = onConnection;
  if (!pin) throw new Error(NOT_ITS_CONVERSATION);
  if (typeof input.tool !== "string") {
    throw new Error("`tool` must name the action to run.");
  }
  const args = isRecord(input.arguments) ? input.arguments : {};
  const bound = bindAction(pin.source, input.tool, args, pin.account, {
    kind: pin.kind,
  });
  if (bound.spec.scope === "channels:manage") throw new Error(PINNED_REFUSAL);
  if (
    bound.conversationId === null ||
    bound.picks !== null ||
    !onConnection.some((p) => p.conversationId === bound.conversationId)
  ) {
    throw new Error(NOT_ITS_CONVERSATION);
  }
  if (bound.filePath !== null) {
    throw new Error(
      "A run started by a channel message sends no file from the organization's files.",
    );
  }
  return { ...input, connection_id: connectionId };
}

/**
 * The channels tool an MCP tool name stands for: the self connection's tools
 * reach a run namespaced by the connection (`<slug>_CHANNELS_…`).
 */
function channelsToolOf(rawName: string): string | null {
  return /(?:^|_)(CHANNELS_[A-Z0-9_]+)$/.exec(rawName)?.[1] ?? null;
}

/**
 * The run's tool set with its channels tools held to its conversation: the
 * two it may call checked on every call, the others left out. `nameMap` maps
 * each MCP tool's raw name to its model-facing key.
 */
export function guardChannelRunTools(
  tools: ToolSet,
  nameMap: ReadonlyMap<string, string>,
  pins: readonly ChannelRunPin[],
): ToolSet {
  if (pins.length === 0) return tools;
  const rawOf = new Map([...nameMap].map(([raw, safe]) => [safe, raw]));
  const guarded: ToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    const channelsTool = channelsToolOf(rawOf.get(name) ?? name);
    if (!channelsTool) {
      guarded[name] = tool;
      continue;
    }
    if (!isChannelRunTool(channelsTool) || !tool.execute) continue;
    const execute = tool.execute as (
      input: unknown,
      options: unknown,
    ) => unknown;
    guarded[name] = {
      ...tool,
      execute: async (input: unknown, options: unknown) =>
        execute(checkChannelRunCall(pins, channelsTool, input), options),
    } as unknown as typeof tool;
  }
  return guarded;
}
