import { describe, expect, test } from "bun:test";
// Load the tool registry first: the channel tools reach it through their
// imports, and importing them on their own hits that cycle.
import "@/tools";
import { z } from "zod";
import { CHANNEL_WORKER_SOURCES } from "@/settings";
import type { StudioContext } from "@/core/studio-context";
import type { ChannelConnection } from "@/storage/channels";
import { CHANNELS_EVENT_LIST } from "./index";
import { JIRA_EVENTS, MESSAGE_EVENT } from "./events";
import { chatProvider } from "./native/chat";
import { jiraProvider } from "./native/jira";
import { CHANNEL_SOURCES, connectionEvents, providerOf } from "./provider";

const types = (events: readonly { type: string }[]) =>
  events.map((e) => e.type);

describe("the events each provider declares", () => {
  test("a chat source emits messages; Jira, comments and issue events", () => {
    for (const source of CHANNEL_WORKER_SOURCES) {
      expect(types(providerOf(source).events)).toEqual(["message"]);
    }
    expect(chatProvider.events).toEqual([MESSAGE_EVENT]);
    expect(jiraProvider.events).toBe(JIRA_EVENTS);
    expect(types(jiraProvider.events)).toEqual([
      "message",
      "issue.created",
      "issue.transitioned",
    ]);
    expect(
      jiraProvider.events.filter((e) => e.exclusive).map((e) => e.type),
    ).toEqual(["issue.transitioned"]);
  });

  test("every event's params convert to JSON schema, every key optional", () => {
    for (const source of CHANNEL_SOURCES) {
      for (const event of providerOf(source).events) {
        const schema = z.toJSONSchema(event.paramsSchema, { io: "input" });
        expect(schema.type).toBe("object");
        expect(schema.required ?? []).toEqual([]);
        expect(event.paramsSchema.safeParse({}).success).toBe(true);
      }
    }
  });

  test("issue params refuse what they don't declare", () => {
    const transitioned = JIRA_EVENTS.find(
      (e) => e.type === "issue.transitioned",
    );
    expect(
      transitioned?.paramsSchema.safeParse({
        from_status: "Doing",
        to_status: "Review",
        board: "12",
      }).success,
    ).toBe(true);
    expect(transitioned?.paramsSchema.safeParse({ sprint: "9" }).success).toBe(
      false,
    );
    expect(
      transitioned?.paramsSchema.safeParse({ to_status: "" }).success,
    ).toBe(false);
  });

  test("a connection added with a share key emits only messages", () => {
    expect(types(connectionEvents({ source: "jira", virtual: false }))).toEqual(
      ["message", "issue.created", "issue.transitioned"],
    );
    expect(types(connectionEvents({ source: "jira", virtual: true }))).toEqual([
      "message",
    ]);
  });
});

const ORG = "org_1";

function listContext(connections: Partial<ChannelConnection>[]) {
  const scopes: unknown[] = [];
  const ctx = {
    auth: { user: { id: "user_1" } },
    organization: { id: ORG, slug: "org-1" },
    access: { check: async () => {} },
    storage: {
      organizationSettings: {
        get: async () => ({ flags: { channels_enabled: true } }),
      },
      channels: {
        listConnections: async (org: string, scope: unknown) => {
          scopes.push(scope);
          return org === ORG ? connections : [];
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, scopes };
}

describe("CHANNELS_EVENT_LIST", () => {
  test("lists a connection's events with their params' JSON schema", async () => {
    const { ctx } = listContext([
      { id: "chan_jira", source: "jira", virtual: false },
    ]);
    const { events } = await CHANNELS_EVENT_LIST.handler(
      { connection_id: "chan_jira" },
      ctx,
    );
    expect(events.map((e) => [e.type, e.exclusive, e.emitted])).toEqual([
      ["message", false, true],
      ["issue.created", false, false],
      ["issue.transitioned", true, false],
    ]);
    const transitioned = events[2]?.params_schema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(transitioned.properties).sort()).toEqual([
      "board",
      "from_status",
      "to_status",
    ]);
  });

  test("refuses a connection the caller's org doesn't hold", async () => {
    const { ctx } = listContext([
      { id: "chan_jira", source: "jira", virtual: false },
    ]);
    await expect(
      CHANNELS_EVENT_LIST.handler({ connection_id: "chan_other" }, ctx),
    ).rejects.toThrow(/not found/);
  });
});
