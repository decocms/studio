/**
 * AUTOMATION_DEX_CHANNELS_GET / AUTOMATION_DEX_CHANNELS_SET
 *
 * Where the org's built-in Dex answers: the default in code
 * (`DEX_DEFAULT_EVENTS`) with the org's overrides on top, per source and
 * event and per connection (`automations/dex-channels.ts`). SET changes only
 * the overrides; an entry set to null follows the default again.
 */

import { isAddedDexTrigger } from "@decocms/shared/automations/channel-trigger";
import { z } from "zod";
import {
  type DexCatchAll,
  type DexChannelChange,
  dexChangeRefusal,
  dexChannelsView,
  findDexCatchAll,
  setDexOverrides,
} from "@/automations/dex-channels";
import {
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";
import type { ChannelConnection } from "@/storage/channels";
import { defineTool } from "../../core/define-tool";

const DexChannelsSchema = z.object({
  automation_id: z.string(),
  /** Off, Dex answers on none of these. */
  active: z.boolean(),
  sources: z.array(
    z.object({
      source: z.string(),
      event_type: z.string(),
      on: z.boolean(),
      default: z.boolean(),
      override: z.boolean().nullable(),
    }),
  ),
  connections: z.array(
    z.object({
      connection_id: z.string(),
      on: z.boolean(),
      name: z.string().nullable(),
      source: z.string().nullable(),
      virtual: z.boolean().nullable(),
    }),
  ),
  warnings: z.array(z.string()),
});

const NO_DEX =
  "This organization has no Dex built-in: Dex isn't a member here.";

const description = (lead: string) =>
  `${lead} Dex answers a message on a channel connection of the org (a share key's too, by its origin's source) when its event is on: the connection's entry if it has one, else the source and event's override, else the default in code (deco.chat messages and Jira comments). Each \`sources\` row says what is on, the default, and the org's override (null: follows the default); \`connections\` lists the connections the org set on or off by id. Worker channels (WhatsApp, Slack…) still answer their bot's mentions themselves, so turning one on answers twice; \`warnings\` says where. To have Dex answer only in some conversations of a connection, leave the connection off here and add a channel_trigger with \`conversation_ids\` to this automation (AUTOMATION_TRIGGER_ADD); AUTOMATION_GET lists the ones it has. \`active\` false: Dex answers nowhere (AUTOMATION_UPDATE turns it on).`;

const answer = async (
  ctx: StudioContext,
  dex: DexCatchAll,
  connections: readonly ChannelConnection[],
) => {
  const triggers = await ctx.storage.automations.listTriggers(dex.automationId);
  return {
    automation_id: dex.automationId,
    active: dex.active,
    ...dexChannelsView(
      dex.overrides,
      connections,
      triggers.filter(isAddedDexTrigger),
    ),
  };
};

export const AUTOMATION_DEX_CHANNELS_GET = defineTool({
  name: "AUTOMATION_DEX_CHANNELS_GET",
  description: description(
    "Where the org's built-in Dex automation answers: every channel source and event with whether Dex takes it, and the connections set by id.",
  ),
  annotations: {
    title: "Get Dex Channels",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({}),
  outputSchema: DexChannelsSchema,
  handler: async (_input, ctx) => {
    requireAuth(ctx);
    const organization = requireOrganization(ctx);
    await ctx.access.check();
    const dex = await findDexCatchAll(ctx.db, organization.id);
    if (!dex) throw new Error(NO_DEX);
    const connections = await ctx.storage.channels.listConnections(
      organization.id,
    );
    return answer(ctx, dex, connections);
  },
});

const On = z
  .boolean()
  .nullable()
  .describe("true on, false off, null back to the default");

export const AUTOMATION_DEX_CHANNELS_SET = defineTool({
  name: "AUTOMATION_DEX_CHANNELS_SET",
  description: description(
    "Turn the org's built-in Dex on or off per channel source and event, or per connection, or clear an entry back to the default; returns the result as AUTOMATION_DEX_CHANNELS_GET does. Changes apply in order.",
  ),
  annotations: {
    title: "Set Dex Channels",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    sources: z
      .array(
        z.object({
          source: z
            .string()
            .describe("A channel source: chat, jira, whatsapp, slack…"),
          event_type: z
            .string()
            .describe(
              "One of the source's conversational events (AUTOMATION_DEX_CHANNELS_GET lists them): message, or comment_created for Jira",
            ),
          on: On,
        }),
      )
      .max(100)
      .optional(),
    connections: z
      .array(
        z.object({
          connection_id: z
            .string()
            .describe(
              "A channel connection of the org, a share key's included (CHANNELS_CONNECTION_LIST); wins over its source",
            ),
          on: On,
        }),
      )
      .max(200)
      .optional(),
  }),
  outputSchema: DexChannelsSchema,
  handler: async (input, ctx) => {
    requireAuth(ctx);
    const organization = requireOrganization(ctx);
    await ctx.access.check();
    const connections = await ctx.storage.channels.listConnections(
      organization.id,
    );
    const changes: DexChannelChange[] = [
      ...(input.sources ?? []),
      ...(input.connections ?? []),
    ];
    if (changes.length === 0) {
      throw new Error("Nothing to change: give sources or connections.");
    }
    const refusals = changes
      .map((change) => dexChangeRefusal(change, connections))
      .filter((why): why is string => why !== null);
    if (refusals.length > 0) throw new Error(refusals.join(" "));
    const dex = await setDexOverrides(ctx.db, organization.id, changes);
    return answer(ctx, dex, connections);
  },
});
