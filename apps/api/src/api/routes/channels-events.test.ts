import { afterEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  type ChannelEventInput,
  setChannelEventStarter,
} from "@/automations/channel-event-workflow";
import type { StudioContext } from "@/core/studio-context";
import type { TokenConnection } from "@/storage/channels";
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

/** The org path's events route over a context that only knows how to look
 *  a token up: nothing but the workflow's start can store anything. */
function eventsRoute(found: TokenConnection) {
  const ctx = {
    organization: { id: found.organizationId },
    storage: {
      channels: { connectionForToken: async () => found },
    },
  } as unknown as StudioContext;
  const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
  app.use("*", async (c, next) => {
    c.set("studioContext", ctx);
    await next();
  });
  app.route("/api/example", createChannelEventsRoutes());
  return (body: string, token = TOKEN) =>
    app.request(`/api/example/channels/connections/${found.id}/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body,
    });
}

const batch = (text: string) =>
  JSON.stringify({
    events: [
      {
        type: "message.upsert",
        message: {
          id: "m-1",
          conversation_id: "chat-1",
          ts: "2026-12-14T12:00:00.000Z",
          text,
        },
      },
    ],
  });

describe("a worker's batch once DBOS is up", () => {
  const started: ChannelEventInput[] = [];
  afterEach(() => {
    started.length = 0;
    setChannelEventStarter(null);
  });
  const recording = () =>
    setChannelEventStarter(async (input) => {
      started.push(input);
      return `run-${started.length}`;
    });

  it("starts the workflow with the body as posted, and answers 200", async () => {
    recording();
    const post = eventsRoute(connection(null));
    const body = batch("hello");
    const before = Date.now();
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1 });
    expect(started).toEqual([
      {
        connectionId: "chan_example",
        body,
        receivedAt: expect.any(Number),
      },
    ]);
    // When the request came, not when the batch is stored.
    expect(started[0]!.receivedAt).toBeGreaterThanOrEqual(before);
    expect(started[0]!.receivedAt).toBeLessThanOrEqual(Date.now());
  });

  it("starts nothing for a request whose token doesn't hold", async () => {
    recording();
    const post = eventsRoute(connection(null));
    const res = await post(batch("hello"), `chit_${"b".repeat(64)}0`);
    expect(res.status).toBe(401);
    expect(started).toEqual([]);
  });

  it("answers 400 and starts nothing for a body that isn't a batch, as before", async () => {
    recording();
    const post = eventsRoute(connection(null));
    for (const body of [
      "not json",
      JSON.stringify({}),
      JSON.stringify({ events: [] }),
      JSON.stringify({ events: [{ type: "message.upsert" }] }),
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(started).toEqual([]);
  });

  it("answers 400 and starts nothing for a file path that isn't Studio's own", async () => {
    recording();
    const post = eventsRoute(connection(null));
    const res = await post(
      JSON.stringify({
        events: [
          {
            type: "person.upsert",
            // Another channel's picture path, not this connection's.
            person: { id: "p-1", avatar_path: "channels/avatars/slack/p-1" },
          },
        ],
      }),
    );
    expect(res.status).toBe(400);
    expect(
      ((await res.json()) as { details: { path: unknown[] }[] }).details[0]
        ?.path,
    ).toEqual(["events", 0, "person", "avatar_path"]);
    expect(started).toEqual([]);
  });

  it("that can't be recorded answers 500, for the worker to send again", async () => {
    setChannelEventStarter(async () => {
      throw new Error("system database down");
    });
    const post = eventsRoute(connection(null));
    expect((await post(batch("hello"))).status).toBe(500);
  });
});
