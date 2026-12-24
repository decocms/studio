import { describe, expect, test } from "bun:test";
// Load the tool registry first: the channel tools reach it through their
// imports, and importing them on their own hits that cycle.
import "@/tools";
import { z } from "zod";
import { CHANNEL_WORKER_SOURCES } from "@/settings";
import type { StudioContext } from "@/core/studio-context";
import type { ChannelConnection } from "@/storage/channels";
import { CHANNELS_EVENT_LIST } from "./index";
import {
  CONVERSATIONAL_EVENT_TYPES,
  DECLARED_EVENTS,
  declaredEvent,
  JIRA_COMMENT_EVENT,
  JIRA_EVENTS,
  JIRA_ISSUE_CREATED_EVENT,
  JIRA_ISSUE_TRANSITIONED_EVENT,
  MESSAGE_EVENT,
  MESSAGE_EVENT_TYPES,
  MESSAGE_EVENTS,
  sourceEvents,
} from "./trigger-events";
import { chatProvider } from "./native/chat";
import { jiraProvider } from "./native/jira";
import { CHANNEL_SOURCES, providerOf } from "./provider";

const types = (events: readonly { type: string }[]) =>
  events.map((e) => e.type);

describe("the events each provider declares", () => {
  test("every source emits messages; Jira names its own events", () => {
    for (const source of CHANNEL_WORKER_SOURCES) {
      expect(types(providerOf(source).events)).toEqual(["message"]);
    }
    expect(chatProvider.events).toBe(MESSAGE_EVENTS);
    expect(jiraProvider.events).toBe(JIRA_EVENTS);
    expect(types(jiraProvider.events)).toEqual([
      "comment_created",
      "issue_created",
      "issue_transitioned",
    ]);
    expect(jiraProvider.events[0]?.label).toBe("New comment");
  });

  test("each provider declares one of the lists the dispatched types come from", () => {
    for (const source of [...CHANNEL_SOURCES, "a-worker-not-configured"]) {
      expect(DECLARED_EVENTS).toContain(providerOf(source).events);
    }
    // What dispatch reads a conversation trigger on: the providers'
    // conversational events, whatever they are named.
    expect(CONVERSATIONAL_EVENT_TYPES).toEqual(
      new Set(
        CHANNEL_SOURCES.flatMap((source) =>
          providerOf(source)
            .events.filter((e) => e.conversational)
            .map((e) => e.type),
        ),
      ),
    );
    expect(CONVERSATIONAL_EVENT_TYPES).toEqual(
      new Set(["message", "comment_created"]),
    );
    // A stored batch is offered to the events that are a message; a status
    // change is not one.
    expect(MESSAGE_EVENT_TYPES).toEqual(
      new Set(["message", "comment_created", "issue_created"]),
    );
  });

  test("an event type means one event, whichever provider declares it", () => {
    const all = DECLARED_EVENTS.flat();
    for (const event of all) {
      expect(declaredEvent(event.type)).toBe(event);
      expect(all.filter((e) => e.type === event.type)).toEqual(
        all.filter((e) => e === event),
      );
    }
    expect(declaredEvent("issue.transitioned")).toBeUndefined();
    expect(declaredEvent(null)).toBeUndefined();
  });

  test("messages and Jira comments carry a conversation, which their params switch off where allowed", () => {
    for (const event of [MESSAGE_EVENT, JIRA_COMMENT_EVENT]) {
      expect(event.conversationOptional).toBe(true);
      for (const conversation of [true, false]) {
        expect(event.paramsSchema.safeParse({ conversation }).success).toBe(
          true,
        );
      }
    }
    expect(JIRA_COMMENT_EVENT.messageKinds).toEqual(["comment"]);
    expect(MESSAGE_EVENT.messageKinds).toBe("any");
  });

  test("Jira's issue events: a new issue is its root message, a status change no message", () => {
    expect(JIRA_ISSUE_CREATED_EVENT.messageKinds).toEqual(["issue"]);
    expect(
      JIRA_ISSUE_CREATED_EVENT.paramsSchema.safeParse({
        conversation_ids: ["board:42"],
      }).success,
    ).toBe(true);
    expect(
      JIRA_ISSUE_CREATED_EVENT.paramsSchema.safeParse({ addressed: "any" })
        .success,
    ).toBe(false);
    expect(JIRA_ISSUE_TRANSITIONED_EVENT.messageKinds).toBeNull();
    const transition = JIRA_ISSUE_TRANSITIONED_EVENT.paramsSchema;
    for (const params of [
      {},
      { to_status: "Doing" },
      { from: { kind: "later" } },
      { to_status: "Doing", from: { kind: "statuses", statuses: ["QA"] } },
    ]) {
      expect(transition.safeParse(params).success).toBe(true);
    }
    for (const params of [
      { to_status: "" },
      { from: { kind: "statuses", statuses: [] } },
      { from: { kind: "sideways" } },
      { column_key: "Doing" },
    ]) {
      expect(transition.safeParse(params).success).toBe(false);
    }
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

  test("message params refuse what they don't declare, connection_ids included", () => {
    expect(
      MESSAGE_EVENT.paramsSchema.safeParse({ conversation_ids: ["g-1"] })
        .success,
    ).toBe(true);
    expect(
      MESSAGE_EVENT.paramsSchema.safeParse({ connection_ids: ["chan_a"] })
        .success,
    ).toBe(false);
    expect(MESSAGE_EVENT.paramsSchema.safeParse({ sprint: "9" }).success).toBe(
      false,
    );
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
    expect(
      events.map((e) => [
        e.type,
        e.label,
        e.conversational,
        e.conversation_optional,
        e.addressed_any,
      ]),
    ).toEqual([
      ["comment_created", "New comment", true, true, true],
      ["issue_created", "Issue created", false, false, false],
      ["issue_transitioned", "Issue moved to a status", false, false, false],
    ]);
    const message = events[0]?.params_schema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(message.properties)).toContain("conversation_ids");
    expect(Object.keys(message.properties)).toContain("conversation");
    expect(Object.keys(message.properties)).not.toContain("connection_ids");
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

describe("sourceEvents", () => {
  test("is what each source's provider declares", () => {
    for (const source of CHANNEL_SOURCES) {
      expect(sourceEvents(source)).toBe(providerOf(source).events);
    }
  });
});
