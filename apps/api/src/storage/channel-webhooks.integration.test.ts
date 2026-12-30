import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { ChannelWebhookStorage } from "./channel-webhooks";
import { ChannelsStorage } from "./channels";

const ORG = "org_1";

describe("a native webhook's connection", () => {
  let database: StudioDatabase;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  it("is found with its organization, never a virtual one", async () => {
    const webhooks = new ChannelWebhookStorage(database.db);
    const created = await new ChannelsStorage(database.db).createConnection({
      organizationId: ORG,
      source: "example",
      externalId: "bot-1",
    });
    if (!created) throw new Error("connection not created");
    const { id } = created.connection;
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
