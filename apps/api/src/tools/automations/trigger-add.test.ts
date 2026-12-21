import { describe, expect, it } from "bun:test";
// Load the tool registry first: trigger-add reaches it through its imports,
// and importing the tool on its own hits that cycle mid-initialization.
import "@/tools";
import type { StudioContext } from "@/core/studio-context";
import type { CreateTriggerInput } from "@/storage/automations";
import { AUTOMATION_TRIGGER_ADD } from "./trigger-add";

const ORG = "org_1";

function contextWith(
  repositories: Record<string, { path: string; externalId?: string | null }>,
) {
  const added: CreateTriggerInput[] = [];
  const ctx = {
    auth: { user: { id: "user_1" } },
    organization: { id: ORG, slug: "org-1" },
    access: { check: async () => {} },
    storage: {
      automations: {
        findById: async (id: string) => ({
          id,
          organization_id: ORG,
          name: "On PRs",
          system_key: null,
        }),
        addTrigger: async (input: CreateTriggerInput) => {
          added.push(input);
          return {
            id: "trg_1",
            automation_id: input.automation_id,
            type: input.type,
            cron_expression: null,
            connection_id: null,
            event_type: input.event_type ?? null,
            params: input.params ?? null,
            created_at: "2026-01-01T00:00:00.000Z",
          };
        },
      },
      repositories: {
        findByRef: async (_org: string, ref: { path: string }) => {
          const repo = repositories[ref.path.toLowerCase()];
          return repo
            ? { provider: "github", externalId: "4242", ...repo }
            : null;
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, added };
}

describe("AUTOMATION_TRIGGER_ADD github_pull_request", () => {
  it("stores the event and the repository in its own spelling", async () => {
    const { ctx, added } = contextWith({
      "acme/storefront": { path: "Acme/Storefront" },
    });
    await AUTOMATION_TRIGGER_ADD.handler(
      {
        automation_id: "auto_1",
        type: "github_pull_request",
        event_type: "github.pull_request.merged",
        params: { repo: "acme/storefront", other: "dropped" },
      },
      ctx,
    );
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      type: "github_pull_request",
      connection_id: null,
      event_type: "github.pull_request.merged",
      params: '{"repo":"Acme/Storefront"}',
    });
  });

  it("refuses a repository the org does not have", async () => {
    const { ctx, added } = contextWith({});
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "github_pull_request",
          event_type: "github.pull_request.opened",
          params: { repo: "acme/storefront" },
        },
        ctx,
      ),
    ).rejects.toThrow(/not one of this organization's GitHub repositories/);
    expect(added).toHaveLength(0);
  });

  it("refuses a repository linked by URL only", async () => {
    const { ctx, added } = contextWith({
      "acme/storefront": { path: "acme/storefront", externalId: null },
    });
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "github_pull_request",
          event_type: "github.pull_request.opened",
          params: { repo: "acme/storefront" },
        },
        ctx,
      ),
    ).rejects.toThrow(/linked by URL only/);
    expect(added).toHaveLength(0);
  });

  it("refuses an event it does not deliver, or no repository", async () => {
    const { ctx, added } = contextWith({
      "acme/storefront": { path: "acme/storefront" },
    });
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "github_pull_request",
          event_type: "github.issues.opened",
          params: { repo: "acme/storefront" },
        },
        ctx,
      ),
    ).rejects.toThrow(/event_type must be one of/);
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "github_pull_request",
          event_type: "github.pull_request.opened",
        },
        ctx,
      ),
    ).rejects.toThrow(/params.repo/);
    expect(added).toHaveLength(0);
  });
});

function channelContext(
  opts: {
    canRead?: boolean;
    channelsEnabled?: boolean;
    /** Connection id → its organization; missing means not found. */
    connections?: Record<string, string>;
    conversations?: string[];
    /** The share key's narrowing, when the caller holds one. */
    channelsScope?: unknown;
  } = {},
) {
  const added: CreateTriggerInput[] = [];
  const holds: { scope: unknown }[] = [];
  const connections = opts.connections ?? { chan_1: ORG };
  const ctx = {
    auth: {
      user: { id: "user_1" },
      ...(opts.channelsScope
        ? { apiKey: { metadata: { channelsScope: opts.channelsScope } } }
        : {}),
    },
    organization: { id: ORG, slug: "org-1" },
    access: {
      check: async () => {},
      can: async (resource: string) =>
        resource === "CHANNELS_MESSAGE_LIST" && (opts.canRead ?? true),
    },
    storage: {
      automations: {
        findById: async (id: string) => ({
          id,
          organization_id: ORG,
          name: "On messages",
          system_key: null,
        }),
        addTrigger: async (input: CreateTriggerInput) => {
          added.push(input);
          return {
            id: "trg_1",
            automation_id: input.automation_id,
            type: input.type,
            cron_expression: null,
            connection_id: null,
            event_type: input.event_type ?? null,
            params: input.params ?? null,
            created_at: "2026-01-01T00:00:00.000Z",
          };
        },
      },
      organizationSettings: {
        get: async () => ({
          flags: { channels_enabled: opts.channelsEnabled ?? true },
        }),
      },
      channels: {
        connectionById: async (id: string) =>
          connections[id]
            ? {
                id,
                organizationId: connections[id],
                source: "whatsapp",
                linked: true,
                virtual: false,
              }
            : null,
        holdsConversation: async (
          _org: string,
          target: { conversationId: string },
          scope: unknown,
        ) => {
          holds.push({ scope });
          return (opts.conversations ?? ["group-1"]).includes(
            target.conversationId,
          );
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, added, holds };
}

describe("AUTOMATION_TRIGGER_ADD channel_message", () => {
  const add = (ctx: StudioContext, extra: Record<string, unknown> = {}) =>
    AUTOMATION_TRIGGER_ADD.handler(
      {
        automation_id: "auto_1",
        type: "channel_message",
        ...extra,
      } as Parameters<typeof AUTOMATION_TRIGGER_ADD.handler>[0],
      ctx,
    );

  it("stores a channel_trigger per connection on its conversational event, the rest of the config as written, conversation on", async () => {
    const { ctx, added } = channelContext({
      connections: { chan_1: ORG, chan_2: ORG },
    });
    const one = await add(ctx, {
      channel_message: { connection_ids: ["chan_1"] },
    });
    expect(one).toMatchObject({ type: "channel_trigger" });
    expect(one.trigger_ids).toBeUndefined();
    const two = await add(ctx, {
      channel_message: {
        connection_ids: ["chan_1", "chan_2"],
        addressed: "mention_or_reply",
        segmentation: { idle_gap_s: null },
      },
    });
    expect(two.trigger_ids).toHaveLength(2);
    const rest = JSON.stringify({
      addressed: "mention_or_reply",
      segmentation: { idle_gap_s: null },
      conversation: true,
    });
    expect(added).toEqual([
      {
        automation_id: "auto_1",
        type: "channel_trigger",
        connection_id: "chan_1",
        event_type: "message",
        params: '{"conversation":true}',
      },
      {
        automation_id: "auto_1",
        type: "channel_trigger",
        connection_id: "chan_1",
        event_type: "message",
        params: rest,
      },
      {
        automation_id: "auto_1",
        type: "channel_trigger",
        connection_id: "chan_2",
        event_type: "message",
        params: rest,
      },
    ]);
  });

  it("refuses a conversation switch in the channel_message config: it is always on there", async () => {
    const { ctx, added } = channelContext();
    await expect(
      add(ctx, {
        channel_message: { connection_ids: ["chan_1"], conversation: false },
      }),
    ).rejects.toThrow(/Invalid channel_message config/);
    expect(added).toHaveLength(0);
  });

  it("refuses a config naming no connection: a message trigger is on one", async () => {
    const { ctx, added } = channelContext();
    await expect(add(ctx)).rejects.toThrow(
      /names its connections in connection_ids/,
    );
    await expect(
      add(ctx, { channel_message: { conversation_ids: ["group-1"] } }),
    ).rejects.toThrow(/names its connections in connection_ids/);
    expect(added).toHaveLength(0);
  });

  it("refuses a config that doesn't parse, and params or event_type beside it", async () => {
    const { ctx, added } = channelContext();
    await expect(
      add(ctx, { channel_message: { addressed: "never" } }),
    ).rejects.toThrow(/Invalid channel_message config: addressed/);
    await expect(add(ctx, { channel_message: { regex: "x" } })).rejects.toThrow(
      /Invalid channel_message config/,
    );
    await expect(add(ctx, { params: { text: "x" } })).rejects.toThrow(
      /takes its config in `channel_message`/,
    );
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "alert_opened",
          channel_message: {},
        },
        ctx,
      ),
    ).rejects.toThrow(/channel_message is for channel_message triggers/);
    expect(added).toHaveLength(0);
  });

  it("refuses a trigger on every message until the bot's own can be told apart", async () => {
    const { ctx, added } = channelContext();
    await expect(
      add(ctx, { channel_message: { addressed: "any" } }),
    ).rejects.toThrow(/can't take every message yet/);
    expect(added).toHaveLength(0);
  });

  it("refuses a caller who can't read the channels it names", async () => {
    for (const [opts, error] of [
      [{ canRead: false }, /can't read channel messages/],
      [{ channelsEnabled: false }, /Channels are not enabled/],
      [{ connections: {} }, /Channel connection chan_1 not found/],
      [
        { connections: { chan_1: "org_other" } },
        /Channel connection chan_1 not found/,
      ],
    ] as const) {
      const { ctx, added } = channelContext(opts);
      await expect(
        add(ctx, { channel_message: { connection_ids: ["chan_1"] } }),
      ).rejects.toThrow(error);
      expect(added).toHaveLength(0);
    }
  });

  it("under a share key narrowed to some conversations, needs ones it reads", async () => {
    const scope = { labelValueIds: ["lv_1"], visibility: "external" };
    const { ctx, added, holds } = channelContext({ channelsScope: scope });
    await expect(
      add(ctx, { channel_message: { connection_ids: ["chan_1"] } }),
    ).rejects.toThrow(/name them in connection_ids and conversation_ids/);
    await expect(
      add(ctx, {
        channel_message: {
          connection_ids: ["chan_1"],
          conversation_ids: ["group-9"],
        },
      }),
    ).rejects.toThrow(/Channel conversation group-9 not found/);
    await add(ctx, {
      channel_message: {
        connection_ids: ["chan_1"],
        conversation_ids: ["group-1"],
      },
    });
    expect(holds.at(-1)).toEqual({
      scope: { labelValueIds: ["lv_1"], canSend: false },
    });
    expect(added).toHaveLength(1);
  });
});

describe("AUTOMATION_TRIGGER_ADD channel_trigger", () => {
  /** `channelContext`, with chan_1 a connection of `source`. */
  const eventContext = (
    source: string,
    opts: Parameters<typeof channelContext>[0] = {},
  ) => {
    const built = channelContext(opts);
    const channels = (
      built.ctx.storage as unknown as {
        channels: { connectionById: (id: string) => Promise<unknown> };
      }
    ).channels;
    const byId = channels.connectionById;
    channels.connectionById = async (id) => {
      const found = await byId(id);
      return found ? { ...found, source } : null;
    };
    return built;
  };
  const add = (ctx: StudioContext, extra: Record<string, unknown>) =>
    AUTOMATION_TRIGGER_ADD.handler(
      {
        automation_id: "auto_1",
        type: "channel_trigger",
        connection_id: "chan_1",
        ...extra,
      } as Parameters<typeof AUTOMATION_TRIGGER_ADD.handler>[0],
      ctx,
    );

  it("stores the connection, the event and its params as written, the conversation on when left out", async () => {
    const { ctx, added } = eventContext("jira");
    await add(ctx, {
      event_type: "message",
      params: { addressed: "mention_or_reply", text: { contains: ["deploy"] } },
    });
    await add(ctx, { event_type: "message" });
    await add(ctx, { event_type: "message", params: { conversation: true } });
    expect(added).toEqual([
      expect.objectContaining({
        type: "channel_trigger",
        connection_id: "chan_1",
        event_type: "message",
        params:
          '{"addressed":"mention_or_reply","text":{"contains":["deploy"]},"conversation":true}',
      }),
      expect.objectContaining({
        event_type: "message",
        params: '{"conversation":true}',
      }),
      expect.objectContaining({
        event_type: "message",
        params: '{"conversation":true}',
      }),
    ]);
  });

  it("refuses the conversation off: one plain run per event has no run path yet", async () => {
    for (const source of ["whatsapp", "jira"]) {
      const { ctx, added } = eventContext(source);
      await expect(
        add(ctx, { event_type: "message", params: { conversation: false } }),
      ).rejects.toThrow(/without a conversation .* can't run yet/);
      await expect(
        add(ctx, { event_type: "message", params: { conversation: "no" } }),
      ).rejects.toThrow(/Invalid params for message: conversation/);
      expect(added).toHaveLength(0);
    }
  });

  it("refuses an event the connection's provider doesn't declare", async () => {
    for (const source of ["whatsapp", "jira"]) {
      const { ctx, added } = eventContext(source);
      await expect(
        add(ctx, { event_type: "issue.transitioned" }),
      ).rejects.toThrow(/has no event 'issue.transitioned': it has message/);
      expect(added).toHaveLength(0);
    }
  });

  it("refuses params that don't parse under the event's schema", async () => {
    const { ctx, added } = eventContext("jira");
    await expect(
      add(ctx, { event_type: "message", params: { sprint: "9" } }),
    ).rejects.toThrow(/Invalid params for message/);
    await expect(
      add(ctx, {
        event_type: "message",
        params: { connection_ids: ["chan_2"] },
      }),
    ).rejects.toThrow(/Invalid params for message/);
    await expect(
      add(ctx, { event_type: "message", params: { addressed: "any" } }),
    ).rejects.toThrow(/can't take every message yet/);
    expect(added).toHaveLength(0);
  });

  it("needs a connection and an event, and takes no channel_message config", async () => {
    const { ctx, added } = eventContext("whatsapp");
    await expect(
      add(ctx, { connection_id: undefined, event_type: "message" }),
    ).rejects.toThrow(/needs connection_id and event_type/);
    await expect(add(ctx, {})).rejects.toThrow(
      /needs connection_id and event_type/,
    );
    await expect(
      add(ctx, { event_type: "message", channel_message: {} }),
    ).rejects.toThrow(/channel_message is for channel_message triggers/);
    expect(added).toHaveLength(0);
  });

  it("refuses a connection of another org, or a caller who can't read channels", async () => {
    for (const [opts, error] of [
      [
        { connections: { chan_1: "org_other" } },
        /Channel connection chan_1 not found/,
      ],
      [{ connections: {} }, /Channel connection chan_1 not found/],
      [{ canRead: false }, /can't read channel messages/],
      [{ channelsEnabled: false }, /Channels are not enabled/],
    ] as const) {
      const { ctx, added } = eventContext("whatsapp", opts);
      await expect(add(ctx, { event_type: "message" })).rejects.toThrow(error);
      expect(added).toHaveLength(0);
    }
  });

  it("under a share key, needs conversations the key reads", async () => {
    const scope = { labelValueIds: ["lv_1"] };
    const { ctx, added } = eventContext("jira", { channelsScope: scope });
    await expect(add(ctx, { event_type: "message" })).rejects.toThrow(
      /name them in params.conversation_ids/,
    );
    await expect(
      add(ctx, {
        event_type: "message",
        params: { conversation_ids: ["group-9"] },
      }),
    ).rejects.toThrow(/Channel conversation group-9 not found/);
    // A connection it holds none of reads as not found, events unlisted.
    await expect(
      add(ctx, {
        event_type: "issue.created",
        params: { conversation_ids: ["group-9"] },
      }),
    ).rejects.toThrow(/Channel conversation group-9 not found/);
    await add(ctx, {
      event_type: "message",
      params: { conversation_ids: ["group-1"] },
    });
    expect(added).toHaveLength(1);
  });

  it("refuses a message trigger on a tool-call automation, channel_message input included", async () => {
    const { ctx, added } = eventContext("whatsapp");
    const automations = (
      ctx.storage as unknown as {
        automations: { findById: (id: string) => Promise<object> };
      }
    ).automations;
    const findById = automations.findById;
    automations.findById = async (id) => ({
      ...(await findById(id)),
      tool_call: '{"connection_id":"conn_1","tool":"T","arguments":{}}',
    });
    await expect(add(ctx, { event_type: "message" })).rejects.toThrow(
      /tool-call automation can't answer channel messages/,
    );
    await expect(
      add(ctx, {
        type: "channel_message",
        connection_id: undefined,
        channel_message: { connection_ids: ["chan_1"] },
      }),
    ).rejects.toThrow(/tool-call automation can't answer channel messages/);
    expect(added).toHaveLength(0);
  });

  it("other triggers' params stay text", async () => {
    const { ctx, added } = channelContext();
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "alert_opened",
          params: { rule: { nested: true } },
        },
        ctx,
      ),
    ).rejects.toThrow(/alert_opened trigger params take text values/);
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "channel_message",
          params: { segmentation: { idle_gap_s: null } },
        },
        ctx,
      ),
    ).rejects.toThrow(/takes its config in `channel_message`/);
    expect(added).toHaveLength(0);
  });
});
