process.env.ENCRYPTION_KEY ??= Buffer.from("0".repeat(32)).toString("base64");

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHmac } from "node:crypto";
import { auth } from "../../auth";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../../database/test-db-pg";
import { CredentialVault } from "../../encryption/credential-vault";
import { ChannelCredentialStorage } from "../../storage/channel-credentials";
import { getSettings } from "../../settings";
import { ChannelsStorage } from "../../storage/channels";
import { __setNativeProviderForTesting } from "../../tools/channels/native";
import { hmacSha256Matches } from "../../tools/channels/native/webhook";
import type { ChannelProvider } from "../../tools/channels/provider";
import { createApp } from "../app";

const SOURCE = "example_native";
const SECRET = "whsec_example_0123456789abcdef0123";
const ORG = "org_1";

const sign = (body: string, secret = SECRET) =>
  createHmac("sha256", secret).update(body).digest("hex");

/**
 * A native source as the route sees one: signs with the connection's
 * `webhook_secret` (`X-Example-Signature`), names each delivery
 * (`X-Example-Delivery`), and sends one message per delivery.
 */
function exampleProvider(handled: unknown[], failNext: { on: boolean }) {
  const provider: ChannelProvider = {
    source: SOURCE,
    runtime: "native",
    credential: "org-integration",
    actions: {},
    events: [],
    ready: async () => {},
    listTools: async () => [],
    callTool: async () => {
      throw new Error("no actions");
    },
    verifyWebhook: async ({ rawBody, headers }, credential) => {
      const secret = credential?.webhook_secret;
      const signature = headers.get("x-example-signature") ?? "";
      return secret && hmacSha256Matches(secret, rawBody, signature)
        ? { ok: true, deliveryId: headers.get("x-example-delivery") }
        : { ok: false };
    },
    handleWebhook: async (payload) => {
      handled.push(payload);
      if (failNext.on) {
        failNext.on = false;
        throw new Error("the source's API is down");
      }
      const { id, text } = payload as { id: string; text: string };
      return [
        {
          type: "message.upsert",
          message: {
            id,
            conversation_id: "room-1",
            ts: new Date("2026-01-01T00:00:00.000Z"),
            text,
          },
        },
      ];
    },
  };
  return provider;
}

describe("the native channel webhook route", () => {
  let database: StudioDatabase;
  let app: Awaited<ReturnType<typeof createApp>>;
  let channels: ChannelsStorage;
  let credentials: ChannelCredentialStorage;
  let handled: unknown[];
  let failNext: { on: boolean };

  const post = (
    source: string,
    connectionId: string,
    body: string,
    headers: Record<string, string> = {},
  ) =>
    app.fetch(
      new Request(
        `http://test/api/_channels/native/${source}/${connectionId}/webhook`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        },
      ),
    );

  const signed = (body: string, delivery?: string) => ({
    "x-example-signature": sign(body),
    ...(delivery ? { "x-example-delivery": delivery } : {}),
  });

  const connect = async (source = SOURCE, org = ORG) => {
    const created = await channels.createConnection({
      organizationId: org,
      source,
      externalId: "bot-1",
    });
    if (!created) throw new Error("connection not created");
    await credentials.set(org, created.connection.id, {
      webhook_secret: SECRET,
    });
    return created.connection.id;
  };

  const messages = (connectionId: string) =>
    database.db
      .selectFrom("channels.messages")
      .select(["external_id", "text"])
      .where("connection_id", "=", connectionId)
      .orderBy("external_id")
      .execute();

  beforeEach(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    credentials = new ChannelCredentialStorage(
      database.db,
      new CredentialVault(getSettings().encryptionKey),
    );
    handled = [];
    failNext = { on: false };
    __setNativeProviderForTesting(exampleProvider(handled, failNext));
    vi.spyOn(auth.api, "getMcpSession").mockResolvedValue(null);
    vi.spyOn(auth.api, "verifyApiKey").mockResolvedValue({
      valid: false,
      error: { message: "invalid api key" },
      key: null,
    } as never);
    app = await createApp({ database, disableNats: true });
  });

  afterEach(async () => {
    __setNativeProviderForTesting(null);
    vi.restoreAllMocks();
    if (app) await app.shutdown();
    if (database) await closeTestPgDatabase(database);
  });

  const BODY = JSON.stringify({ id: "m-1", text: "hello" });

  it("answers 404 alike for an unknown source, one without webhooks, and a connection that isn't the source's", async () => {
    const id = await connect();
    const jira = await connect("jira", "org_456");
    const other = await connect("discord", "org_123");
    for (const [source, connectionId] of [
      ["nope", id],
      ["jira", jira],
      [SOURCE, "chan_missing"],
      [SOURCE, other],
      [SOURCE, jira],
    ] as const) {
      const res = await post(source, connectionId, BODY, signed(BODY, "d-1"));
      expect(res.status, `${source}/${connectionId}`).toBe(404);
      expect(await res.json()).toEqual({ error: "Unknown webhook" });
    }
    expect(handled).toEqual([]);
  });

  it("answers 401 to a delivery that isn't signed with the connection's secret, before reading it", async () => {
    const id = await connect();
    const bare = (
      await channels.createConnection({
        organizationId: ORG,
        source: SOURCE,
        externalId: "bot-no-credential",
      })
    )?.connection.id;
    if (!bare) throw new Error("connection not created");
    for (const [connectionId, headers] of [
      [id, {}],
      [
        id,
        {
          "x-example-signature": sign(
            BODY,
            "another-secret-0123456789abcdef0123",
          ),
        },
      ],
      [id, { "x-example-signature": sign(`${BODY} `) }],
      [bare, signed(BODY, "d-1")],
    ] as const) {
      const res = await post(SOURCE, connectionId, BODY, headers);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Invalid signature" });
    }
    expect(handled).toEqual([]);
    expect(await messages(id)).toEqual([]);
  });

  it("answers 400 to a signed body that isn't JSON", async () => {
    const id = await connect();
    const res = await post(SOURCE, id, "not json", signed("not json", "d-1"));
    expect(res.status).toBe(400);
    expect(handled).toEqual([]);
  });

  it("ingests a delivery once, and acknowledges its redelivery without handling it again", async () => {
    const id = await connect();
    const first = await post(SOURCE, id, BODY, signed(BODY, "d-1"));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ accepted: 1 });
    expect(await messages(id)).toEqual([{ external_id: "m-1", text: "hello" }]);

    const again = await post(SOURCE, id, BODY, signed(BODY, "d-1"));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ accepted: 0, duplicate: true });
    expect(handled).toHaveLength(1);

    const next = JSON.stringify({ id: "m-2", text: "again" });
    expect((await post(SOURCE, id, next, signed(next, "d-2"))).status).toBe(
      200,
    );
    expect(handled).toHaveLength(2);
    expect(await messages(id)).toHaveLength(2);
  });

  it("handles every delivery when the source names none", async () => {
    const id = await connect();
    for (let i = 0; i < 2; i++) {
      expect((await post(SOURCE, id, BODY, signed(BODY))).status).toBe(200);
    }
    expect(handled).toHaveLength(2);
    expect(await messages(id)).toHaveLength(1);
  });

  it("takes in the redelivery of a delivery that failed", async () => {
    const id = await connect();
    failNext.on = true;
    const failed = await post(SOURCE, id, BODY, signed(BODY, "d-1"));
    expect(failed.status).toBe(500);
    expect(await messages(id)).toEqual([]);

    const retry = await post(SOURCE, id, BODY, signed(BODY, "d-1"));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ accepted: 1 });
    expect(handled).toHaveLength(2);
    expect(await messages(id)).toHaveLength(1);
  });
});
