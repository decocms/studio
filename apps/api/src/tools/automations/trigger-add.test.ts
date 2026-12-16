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

  it("stores the config as written; every default may be omitted", async () => {
    const { ctx, added } = channelContext();
    await add(ctx);
    const config = {
      connection_ids: ["chan_1"],
      addressed: "mention_or_reply",
      segmentation: { idle_gap_s: null },
    };
    await add(ctx, { channel_message: config });
    expect(added).toEqual([
      expect.objectContaining({
        type: "channel_message",
        params: "{}",
        connection_id: null,
        event_type: null,
      }),
      expect.objectContaining({ params: JSON.stringify(config) }),
    ]);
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
    await expect(add(ctx)).rejects.toThrow(/name them in connection_ids/);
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

describe("AUTOMATION_TRIGGER_ADD one-off cron (run_at)", () => {
  const base = { automation_id: "auto_1", type: "cron" as const };

  it("refuses run_at together with cron_expression", async () => {
    const { ctx, added } = contextWith({});
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          ...base,
          cron_expression: "0 12 * * *",
          run_at: "2099-01-01T00:00:00Z",
        },
        ctx,
      ),
    ).rejects.toThrow("not both");
    expect(added).toHaveLength(0);
  });

  it("refuses a run_at in the past or on a non-cron trigger", async () => {
    const { ctx, added } = contextWith({});
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        { ...base, run_at: "2020-01-01T00:00:00Z" },
        ctx,
      ),
    ).rejects.toThrow("future");
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "webhook",
          run_at: "2099-01-01T00:00:00Z",
        },
        ctx,
      ),
    ).rejects.toThrow("run_at is for cron triggers");
    expect(added).toHaveLength(0);
  });
});
