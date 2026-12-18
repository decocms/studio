import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import { ChannelCredentialStorage } from "./channel-credentials";
import { ChannelWebhookStorage } from "./channel-webhooks";
import { ChannelsStorage } from "./channels";

const ORG = "org_1";
const OTHER_ORG = "org_456";
// Webhook secrets are at least 32 characters.
const FIRST = "first-secret-0123456789abcdef01234";
const SECOND = "second-secret-0123456789abcdef0123";
const OTHER = "other-secret-0123456789abcdef01234";

describe("a native connection's credential and its webhook's connection", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let credentials: ChannelCredentialStorage;
  let webhooks: ChannelWebhookStorage;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    credentials = new ChannelCredentialStorage(
      database.db,
      new CredentialVault("0".repeat(64)),
    );
    webhooks = new ChannelWebhookStorage(database.db);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const connect = async (org: string, externalId = "bot-1") => {
    const created = await channels.createConnection({
      organizationId: org,
      source: "example",
      externalId,
    });
    if (!created) throw new Error("connection not created");
    return created.connection.id;
  };

  const stored = () =>
    database.db
      .selectFrom("channels.connection_credentials")
      .select(["connection_id", "encrypted_value"])
      .execute();

  it("saves, reads back, rotates and forgets it, encrypted at rest", async () => {
    const id = await connect(ORG);
    expect(await credentials.get(ORG, id)).toBeNull();

    expect(await credentials.set(ORG, id, { webhook_secret: FIRST })).toBe(
      true,
    );
    expect(await credentials.get(ORG, id)).toEqual({ webhook_secret: FIRST });
    const [row] = await stored();
    expect(row?.encrypted_value).not.toContain(FIRST);

    expect(
      await credentials.set(ORG, id, {
        webhook_secret: SECOND,
        bot_token: "tok",
      }),
    ).toBe(true);
    expect(await credentials.get(ORG, id)).toEqual({
      webhook_secret: SECOND,
      bot_token: "tok",
    });
    expect(await stored()).toHaveLength(1);

    expect(await credentials.delete(ORG, id)).toBe(true);
    expect(await credentials.delete(ORG, id)).toBe(false);
    expect(await credentials.get(ORG, id)).toBeNull();
  });

  it("is never saved on, or read from, another organization's connection", async () => {
    const foreign = await connect(OTHER_ORG);
    expect(await credentials.set(ORG, foreign, { webhook_secret: OTHER })).toBe(
      false,
    );
    expect(await credentials.set(ORG, "chan_missing", { bot_token: "x" })).toBe(
      false,
    );
    expect(await stored()).toEqual([]);

    await credentials.set(OTHER_ORG, foreign, { webhook_secret: OTHER });
    expect(await credentials.get(ORG, foreign)).toBeNull();
    expect(await credentials.delete(ORG, foreign)).toBe(false);
  });

  it("goes with its connection", async () => {
    const id = await connect(ORG);
    await credentials.set(ORG, id, { webhook_secret: OTHER });
    await channels.deleteConnection(ORG, id);
    expect(await stored()).toEqual([]);
  });

  it("finds a webhook's connection with its organization, never a virtual one", async () => {
    const id = await connect(ORG);
    expect(await webhooks.connection(id)).toMatchObject({
      id,
      organizationId: ORG,
      source: "example",
      organization: { id: ORG },
    });
    expect(await webhooks.connection("chan_missing")).toBeNull();
    await database.db
      .updateTable("channels.connections")
      .set({ virtual_origin_id: "chan_origin" })
      .where("id", "=", id)
      .execute();
    expect(await webhooks.connection(id)).toBeNull();
  });
});
