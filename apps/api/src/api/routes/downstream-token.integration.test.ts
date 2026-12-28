import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { Hono } from "hono";
import type { StudioContext } from "../../core/studio-context";
import { CredentialVault } from "../../encryption/credential-vault";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import type { StudioDatabase } from "../../database";
import { getSettings, setGlobalSettings } from "../../settings";
import { createDownstreamTokenRoutes } from "./downstream-token";

describe("Downstream Token Routes", () => {
  let database: StudioDatabase;
  let app: Hono<{ Variables: { studioContext: StudioContext } }>;

  beforeEach(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);

    // Create test connection for FK constraint
    const { sql } = await import("kysely");
    const now = new Date().toISOString();
    await sql`
      INSERT INTO connections (id, organization_id, created_by, title, connection_type, connection_url, status, created_at, updated_at)
      VALUES ('conn_1', 'org_test', 'user_test', 'Test', 'HTTP', 'https://test.com', 'active', ${now}, ${now})
      ON CONFLICT (id) DO NOTHING
    `.execute(database.db);

    const vault = new CredentialVault(CredentialVault.generateKey());

    const ctx = {
      db: database.db,
      vault,
      organization: { id: "org_1" },
      auth: { user: { id: "user_1" } },
      storage: {
        connections: {
          findById: mock(async () => ({ id: "conn_1" })),
        },
      },
    } as unknown as StudioContext;

    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("studioContext", ctx);
      await next();
    });
    app.route("/", createDownstreamTokenRoutes());
  });

  afterEach(async () => {
    await closeTestPgDatabase(database);
    mock.restore();
  });

  it("rejects invalid tokenEndpoint", async () => {
    const res = await app.request("/connections/conn_1/oauth-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accessToken: "at",
        tokenEndpoint: "not-a-url",
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("tokenEndpoint must be a valid URL");
  });

  it("rejects non-http(s) tokenEndpoint", async () => {
    const res = await app.request("/connections/conn_1/oauth-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accessToken: "at",
        tokenEndpoint: "javascript:alert(1)",
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("tokenEndpoint must be an http(s) URL");
  });

  it("accepts http(s) tokenEndpoint", async () => {
    const res = await app.request("/connections/conn_1/oauth-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accessToken: "at",
        refreshToken: "rt",
        expiresIn: 3600,
        tokenEndpoint: "https://example.com/token",
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; expiresAt: string };
    expect(body.success).toBe(true);
    expect(body.expiresAt).toBeTruthy();
  });

  it("stores expiresIn: 0 as already-expired, not never-expiring", async () => {
    const res = await app.request("/connections/conn_1/oauth-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accessToken: "at",
        expiresIn: 0,
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; expiresAt: string };
    expect(body.success).toBe(true);
    expect(body.expiresAt).toBeTruthy();
    expect(new Date(body.expiresAt).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("rejects a non-finite expiresIn", async () => {
    const res = await app.request("/connections/conn_1/oauth-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accessToken: "at",
        expiresIn: "not-a-number",
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("expiresIn must be a finite number");
  });

  describe("the channel worker is told once the token is saved", () => {
    const original = getSettings();
    let received: { auth: string | null; body: unknown; saved: number }[];
    let answer: () => Promise<Response>;
    let worker: ReturnType<typeof Bun.serve>;

    beforeEach(() => {
      received = [];
      answer = async () => new Response(null, { status: 202 });
      worker = Bun.serve({
        port: 0,
        fetch: async (req) => {
          const { sql } = await import("kysely");
          const rows = await sql<{ n: number }>`
            SELECT count(*)::int AS n FROM downstream_tokens WHERE "connectionId" = 'conn_1'
          `.execute(database.db);
          received.push({
            auth: req.headers.get("authorization"),
            body: await req.json(),
            saved: rows.rows[0]?.n ?? 0,
          });
          return answer();
        },
      });
      setGlobalSettings({
        ...original,
        channelsWorkers: {
          whatsapp: { url: worker.url.origin, token: "wa-token" },
        },
      });
    });

    afterEach(() => {
      setGlobalSettings(original);
      worker.stop(true);
    });

    const save = () =>
      app.request("/connections/conn_1/oauth-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken: "at", expiresIn: 3600 }),
      });
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(20);
    };

    it("names the org and the connection, after the token is stored", async () => {
      const res = await save();
      expect(res.status).toBe(200);
      await until(() => received.length > 0);
      expect(received).toEqual([
        {
          auth: "Bearer wa-token",
          body: {
            org_id: "org_1",
            connection_id: "conn_1",
            token_at: expect.any(String),
          },
          saved: 1,
        },
      ]);
    });

    it("answers without waiting for the worker, and the same when it fails", async () => {
      let release = () => {};
      answer = () =>
        new Promise((resolve) => {
          release = () => resolve(new Response(null, { status: 500 }));
        });
      const started = Date.now();
      const res = await save();
      expect(res.status).toBe(200);
      expect(((await res.json()) as { success: boolean }).success).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_000);
      await until(() => received.length > 0);
      expect(received).toHaveLength(1);
      release();
    });

    it("tells nobody when this Studio has no WhatsApp worker", async () => {
      setGlobalSettings({ ...original, channelsWorkers: {} });
      const res = await save();
      expect(res.status).toBe(200);
      await Bun.sleep(100);
      expect(received).toEqual([]);
    });
  });
});
