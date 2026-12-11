/**
 * Which board a `jira_transition` trigger watches, and with whose credential.
 *
 * A trigger names its site's Jira channel connection and the board's
 * conversation on it (`board:<id>`, migration 303). One with no connection,
 * from before that migration or whose connection went, reads the org's
 * integration and its board, as every trigger did before.
 */

import type { StudioContext } from "@/core/studio-context";
import type { JiraTriggerBoard } from "@/storage/automations";
import type { AutomationTrigger, OrgJiraIntegration } from "@/storage/types";

type ChannelColumns = Pick<
  AutomationTrigger,
  "channel_connection_id" | "channel_conversation_id"
>;

const BOARD_CONVERSATION = /^board:(\d+)$/;

function boardConversationId(boardId: string): string {
  return `board:${boardId}`;
}

/** The board id in a `board:<id>` conversation id; null for anything else. */
function boardOfConversation(conversationId: string | null): string | null {
  return conversationId?.match(BOARD_CONVERSATION)?.[1] ?? null;
}

/** Whether the trigger names its connection, rather than reading the org's
 *  integration. */
export function isBound(trigger: ChannelColumns): boolean {
  return trigger.channel_connection_id !== null;
}

/** Whether the trigger reads this integration's credential. */
export function triggerReads(
  trigger: ChannelColumns,
  integration: Pick<OrgJiraIntegration, "connectionId">,
): boolean {
  return (
    !isBound(trigger) ||
    trigger.channel_connection_id === integration.connectionId
  );
}

/** The board a trigger watches on the integration it reads: its
 *  conversation's, or the integration's when it names none. */
function triggerBoard(
  trigger: ChannelColumns,
  integration: Pick<OrgJiraIntegration, "boardId">,
): string | null {
  return (
    (isBound(trigger)
      ? boardOfConversation(trigger.channel_conversation_id)
      : null) ?? integration.boardId
  );
}

/** The triggers that read this integration, by the board each watches. */
export function triggersByBoard<T extends ChannelColumns>(
  triggers: readonly T[],
  integration: Pick<OrgJiraIntegration, "connectionId" | "boardId">,
): Map<string | null, T[]> {
  const out = new Map<string | null, T[]>();
  for (const trigger of triggers) {
    if (!triggerReads(trigger, integration)) continue;
    const board = triggerBoard(trigger, integration);
    out.set(board, [...(out.get(board) ?? []), trigger]);
  }
  return out;
}

/**
 * The credential and board a run fired by this trigger works with. Null when
 * Jira is disconnected. A manual fire with no trigger reads the org's.
 */
export async function integrationForTrigger(
  ctx: StudioContext,
  organizationId: string,
  trigger: ChannelColumns | null,
): Promise<{ integration: OrgJiraIntegration; boardId: string | null } | null> {
  const connectionId = trigger?.channel_connection_id ?? null;
  const integration = connectionId
    ? await ctx.storage.jiraIntegrations.getByConnection(
        organizationId,
        connectionId,
      )
    : await ctx.storage.jiraIntegrations.getByOrg(organizationId);
  if (!integration) return null;
  return {
    integration,
    boardId: trigger ? triggerBoard(trigger, integration) : integration.boardId,
  };
}

/**
 * The board a new trigger watches. Named, it must be one of the org's Jira
 * connections and a board conversation on it; left out, the org's one
 * integration with a board, or none (the trigger then reads the org's
 * integration) when there is none.
 */
export async function resolveTriggerBoard(
  ctx: StudioContext,
  organizationId: string,
  input: { connectionId?: string; conversationId?: string },
): Promise<JiraTriggerBoard> {
  if (input.connectionId === undefined) {
    if (input.conversationId !== undefined) {
      throw new Error("Pass connection_id with conversation_id");
    }
    const boards =
      await ctx.storage.jiraIntegrations.listChannelBoards(organizationId);
    const [only, ...more] = boards;
    if (!only) return { connectionId: null, conversationId: null };
    if (more.length > 0) {
      throw new Error(
        "This organization watches several Jira boards: pass connection_id and conversation_id",
      );
    }
    return {
      connectionId: only.connectionId,
      conversationId: boardConversationId(only.boardId),
    };
  }
  const integration = await ctx.storage.jiraIntegrations.getByConnection(
    organizationId,
    input.connectionId,
  );
  if (!integration) {
    throw new Error(
      `${input.connectionId} is not one of this organization's Jira connections`,
    );
  }
  const conversationId =
    input.conversationId ??
    (integration.boardId ? boardConversationId(integration.boardId) : null);
  if (conversationId === null) {
    return { connectionId: input.connectionId, conversationId: null };
  }
  const known =
    boardOfConversation(conversationId) !== null &&
    (await ctx.storage.channels.holdsConversation(
      organizationId,
      { connectionId: input.connectionId, conversationId },
      null,
    ));
  if (!known) {
    throw new Error(
      `${conversationId} is not a board conversation of connection ${input.connectionId}`,
    );
  }
  return { connectionId: input.connectionId, conversationId };
}
