/**
 * Migration 337 gives the label rule tools to custom roles holding every
 * `channels:share` tool, once, and leaves any other role as it is. Run
 * again over the migrated schema, it changes nothing. It also takes a label a
 * person set on an internal conversation as their word that it is internal.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Kysely, sql } from "kysely";
import type { StudioDatabase } from "../src/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../src/database/test-db-pg";
import { ChannelsStorage } from "../src/storage/channels";
import { up as up337 } from "./337-channel-label-rules";

const ORG = "org_1";
const SHARE = [
  "CHANNELS_CONVERSATION_LABEL",
  "CHANNELS_SHARE_KEY_CREATE",
  "CHANNELS_SHARE_KEY_LIST",
  "CHANNELS_SHARE_KEY_REVOKE",
];
const LIST = "CHANNELS_LABEL_RULE_LIST";
const RULE_TOOLS = [
  LIST,
  "CHANNELS_LABEL_RULE_SAVE",
  "CHANNELS_LABEL_RULE_DELETE",
  "CHANNELS_LABEL_RULE_TRUST_SET",
];

describe("migration 337 — channel label rules", () => {
  let database: StudioDatabase;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  const migrate = () => up337(database.db as unknown as Kysely<unknown>);

  const role = async (id: string, permission: unknown) => {
    await sql`
      INSERT INTO "organizationRole" (id, "organizationId", role, permission, "createdAt")
      VALUES (${id}, ${ORG}, ${id},
        ${typeof permission === "string" ? permission : JSON.stringify(permission)}, now())
    `.execute(database.db);
  };
  const selfOf = async (id: string) => {
    const { rows } = await sql<{ permission: string }>`
      SELECT permission FROM "organizationRole" WHERE id = ${id}
    `.execute(database.db);
    return (JSON.parse(rows[0]?.permission ?? "{}") as { self?: unknown }).self;
  };

  it("adds them to a role holding every channels:share tool, once", async () => {
    await role("role-share", { self: SHARE, other: ["x"] });
    await role("role-half", { self: [...SHARE, LIST] });
    await role("role-some", { self: SHARE.slice(1) });
    await role("role-all", { self: ["*", ...SHARE] });
    await role("role-bad", "not json CHANNELS_CONVERSATION_LABEL");

    await migrate();
    await migrate();

    expect(await selfOf("role-share")).toEqual([...SHARE, ...RULE_TOOLS]);
    expect(await selfOf("role-half")).toEqual([...SHARE, ...RULE_TOOLS]);
    expect(await selfOf("role-some")).toEqual(SHARE.slice(1));
    expect(await selfOf("role-all")).toEqual(["*", ...SHARE]);
    const { rows } = await sql<{ permission: string }>`
      SELECT permission FROM "organizationRole" WHERE id = 'role-bad'
    `.execute(database.db);
    expect(rows[0]?.permission).toBe("not json CHANNELS_CONVERSATION_LABEL");
  });

  it("keeps internal the ones a person labelled, the only trace there is", async () => {
    const channels = new ChannelsStorage(database.db);
    const created = await channels.createConnection({
      organizationId: ORG,
      source: "example",
      externalId: "a-1",
    });
    const at = created?.connection.id ?? "";
    const { value } = await channels.createLabel(ORG, {
      key: "client",
      value: "acme",
    });
    const id = value?.id ?? "";
    const from = { participants: [{ email: "ana@acme.example" }] };
    const conversation = (name: string, extra = {}) => ({
      type: "conversation.upsert" as const,
      conversation: { id: name, ...from, ...extra },
    });
    await channels.ingest(ORG, at, [
      conversation("by-hand"),
      conversation("by-source", { labels: [{ key: "tier", value: "trial" }] }),
      conversation("external", { visibility: "external" }),
      // Made internal by hand and never labelled: nothing says so.
      conversation("untraced"),
    ]);
    for (const conversationId of ["by-hand", "external"]) {
      await channels.labelConversation(ORG, {
        connectionId: at,
        conversationId,
        add: [id],
        remove: [],
      });
    }
    await sql`UPDATE channels.conversations SET visibility_source = NULL`.execute(
      database.db,
    );

    await migrate();

    const { conversations } = await channels.listConversations(ORG, {
      connectionId: at,
      limit: 10,
    });
    expect(
      conversations.filter((c) => c.visibility_by_person).map((c) => c.id),
    ).toEqual(["by-hand"]);
    await channels.saveLabelRule(ORG, at, {
      kind: "email_domain",
      value: "acme.example",
      labelValueId: id,
    });
    const asked = await channels.trustParticipants(ORG, at, {
      trusted: true,
      userId: null,
    });
    expect(
      "toShare" in asked && asked.toShare.conversations.map((c) => c.id),
    ).toEqual(["by-source", "untraced"]);
  });
});
