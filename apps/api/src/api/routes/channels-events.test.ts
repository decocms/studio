import { afterEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  type ChannelIngestInput,
  channelIngestWorkflowId,
  setChannelIngestStarter,
} from "@/automations/channel-ingest-workflow";
import type { StudioContext } from "@/core/studio-context";
import type { ChannelEvent, TokenConnection } from "@/storage/channels";
import { DM_SOURCE_CONNECTION_ENV } from "@/tools/channel-accounts/dm-channel";
import {
  createChannelEventsRoutes,
  createChannelIngestRoutes,
} from "./channels-events";

const TOKEN = `chit_${"a".repeat(64)}`;

const connection = (metadata: string | null): TokenConnection => ({
  id: "chan_example",
  organizationId: "org_example",
  source: "discord",
  externalId: "bot-1",
  name: null,
  kind: null,
  organization: {
    id: "org_example",
    slug: "example",
    name: "Example",
    metadata,
  },
});

/** The routes over a context that only knows how to look a token up. */
function ingest(found: TokenConnection | null) {
  const lookups: string[] = [];
  const ctx = {
    storage: {
      channels: {
        connectionForToken: async (token: string) => {
          lookups.push(token);
          return found;
        },
      },
    },
  } as unknown as StudioContext;
  const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
  app.use("*", async (c, next) => {
    c.set("studioContext", ctx);
    await next();
  });
  app.route("/api/channels/ingest", createChannelIngestRoutes());
  const call = (route: string, authorization?: string) =>
    app.request(`/api/channels/ingest/${route}`, {
      method: route === "whoami" ? "GET" : "POST",
      headers: {
        ...(authorization ? { authorization } : {}),
        "content-type": "application/json",
      },
      body: route === "whoami" ? undefined : "{}",
    });
  return { call, lookups };
}

const ROUTES = ["whoami", "events", "uploads"];

describe("channel ingestion by the token alone", () => {
  it("never looks up what is not shaped like a token", async () => {
    const { call, lookups } = ingest(connection(null));
    for (const authorization of [
      undefined,
      "Bearer",
      "Bearer not-a-token",
      `Basic ${TOKEN}`,
      `Bearer ${TOKEN}0`,
      `Bearer ${TOKEN.slice(0, -1)}`,
      `Bearer ${TOKEN.toUpperCase()}`,
      `Bearer chit_${"g".repeat(64)}`,
    ]) {
      for (const route of ROUTES) {
        const res = await call(route, authorization);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "Unauthorized" });
      }
    }
    expect(lookups).toEqual([]);
  });

  it("answers an unknown token and an archived organization's the same way", async () => {
    for (const found of [
      null,
      connection(JSON.stringify({ archived: true })),
    ]) {
      const { call, lookups } = ingest(found);
      for (const route of ROUTES) {
        const res = await call(route, `Bearer ${TOKEN}`);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "Unauthorized" });
      }
      expect(lookups).toEqual([TOKEN, TOKEN, TOKEN]);
    }
  });
});

/** A query that finds nothing: no notice blocks the org. */
const noRows: unknown = new Proxy(
  {},
  {
    get: (_, key) =>
      key === "then"
        ? undefined
        : key === "executeTakeFirst" || key === "execute"
          ? async () => undefined
          : () => noRows,
  },
);

/** The org path's events route over a context whose storage only records
 *  the batch. */
function eventsRoute(found: TokenConnection) {
  const ingested: ChannelEvent[][] = [];
  const ctx = {
    organization: { id: found.organizationId },
    db: { selectFrom: () => noRows },
    orgFs: null,
    storage: {
      channels: {
        connectionForToken: async () => found,
        ingest: async (_org: string, _conn: string, events: ChannelEvent[]) => {
          ingested.push(events);
          return { addressed: [], inserted: [] };
        },
        recordAvatarPaths: async () => {},
      },
    },
  } as unknown as StudioContext;
  const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
  app.use("*", async (c, next) => {
    c.set("studioContext", ctx);
    await next();
  });
  app.route("/api/example", createChannelEventsRoutes());
  const post = (events: unknown[]) =>
    app.request(`/api/example/channels/connections/${found.id}/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ events }),
    });
  return { post, ingested };
}

const upsert = (over: Record<string, unknown> = {}) => ({
  type: "message.upsert",
  message: {
    id: "m-1",
    conversation_id: "chat-1",
    ts: "2026-12-14T12:00:00.000Z",
    text: "hello",
    ...over,
  },
});

describe("a worker's batch", () => {
  const started: ChannelIngestInput[] = [];
  afterEach(() => {
    started.length = 0;
    setChannelIngestStarter(null);
    delete process.env[DM_SOURCE_CONNECTION_ENV];
  });
  const recording = () =>
    setChannelIngestStarter(async (input) => {
      started.push(input);
    });

  it("without a hand-over is recorded as a workflow, as posted, and answered before it is stored", async () => {
    recording();
    const { post, ingested } = eventsRoute(connection(null));
    const events = [upsert()];
    const res = await post(events);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1 });
    expect(ingested).toEqual([]);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      organizationId: "org_example",
      connectionId: "chan_example",
      source: "discord",
      events,
    });
  });

  it("with a hand-over is stored in the request, which answers `handed`", async () => {
    recording();
    process.env[DM_SOURCE_CONNECTION_ENV] = "chan_example";
    const { post, ingested } = eventsRoute(connection(null));
    const res = await post([upsert({ handed_over: true })]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1, handed: 0 });
    expect(ingested).toHaveLength(1);
    expect(started).toEqual([]);
  });

  it("a hand-over from any other connection is not one: recorded", async () => {
    recording();
    const { post, ingested } = eventsRoute(connection(null));
    const res = await post([upsert({ handed_over: true })]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1 });
    expect(ingested).toEqual([]);
    expect(started).toHaveLength(1);
  });

  it("that can't be recorded answers 500, for the worker to send again", async () => {
    setChannelIngestStarter(async () => {
      throw new Error("system database down");
    });
    const { post, ingested } = eventsRoute(connection(null));
    const res = await post([upsert()]);
    expect(res.status).toBe(500);
    expect(ingested).toEqual([]);
  });

  it("is stored in the request while DBOS isn't up", async () => {
    const { post, ingested } = eventsRoute(connection(null));
    const res = await post([upsert()]);
    expect(res.status).toBe(200);
    expect(ingested).toHaveLength(1);
  });
});

describe("channelIngestWorkflowId", () => {
  const events = [upsert(), upsert({ id: "m-2" })];

  it("the same batch sent again joins its workflow", () => {
    const id = channelIngestWorkflowId({ connectionId: "chan_a", events });
    expect(id).toStartWith("chingest:chan_a:");
    expect(
      channelIngestWorkflowId({
        connectionId: "chan_a",
        events: JSON.parse(JSON.stringify(events)),
      }),
    ).toBe(id);
  });

  it("another connection's, or an edit, is another workflow", () => {
    const id = channelIngestWorkflowId({ connectionId: "chan_a", events });
    expect(
      channelIngestWorkflowId({ connectionId: "chan_b", events }),
    ).not.toBe(id);
    expect(
      channelIngestWorkflowId({
        connectionId: "chan_a",
        events: [upsert({ text: "edited" }), upsert({ id: "m-2" })],
      }),
    ).not.toBe(id);
  });
});
