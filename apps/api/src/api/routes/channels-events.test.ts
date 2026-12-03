import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import type { TokenConnection } from "@/storage/channels";
import { createChannelIngestRoutes } from "./channels-events";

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
