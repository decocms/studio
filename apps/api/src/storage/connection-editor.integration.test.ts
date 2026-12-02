import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import type { StudioDatabase } from "../database";
import { ConnectionStorage } from "./connection";
import { OrganizationSettingsStorage } from "./organization-settings";
import { CredentialVault } from "../encryption/credential-vault";
import { getEditorConnectionId } from "@decocms/shared/sdk";

const ORG = "org_123";
const EDITOR_ID = getEditorConnectionId(ORG);

describe("ConnectionStorage: well-known deco Editor connection", () => {
  let database: StudioDatabase;
  let settings: OrganizationSettingsStorage;
  let origins: string[];
  let storage: ConnectionStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    settings = new OrganizationSettingsStorage(database.db);
    storage = new ConnectionStorage(
      database.db,
      new CredentialVault(CredentialVault.generateKey()),
      () => origins,
    );
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  beforeEach(async () => {
    origins = ["https://editor.decocms.com"];
    await database.db.deleteFrom("organization_settings").execute();
  });

  it("does not exist with the flag off (unset or false)", async () => {
    expect(await storage.findById(EDITOR_ID, ORG)).toBeNull();
    expect(await storage.findPublicById(EDITOR_ID)).toBeNull();
    await settings.upsert(ORG, { flags: { editor_v8: false } });
    expect(await storage.findById(EDITOR_ID, ORG)).toBeNull();
  });

  it("is served in memory with the flag on, with no stored credential", async () => {
    await settings.upsert(ORG, { flags: { editor_v8: true } });
    const conn = await storage.findById(EDITOR_ID, ORG);
    expect(conn).toMatchObject({
      id: EDITOR_ID,
      organization_id: ORG,
      connection_type: "HTTP",
      connection_url: "https://editor.decocms.com/mcp",
      connection_token: null,
      connection_headers: null,
      oauth_config: null,
      status: "active",
    });
    const pub = await storage.findPublicById(EDITOR_ID);
    expect(pub?.has_connection_token).toBe(false);
    expect(pub && "connection_token" in pub).toBe(false);
    // Never a row: the org's list is untouched.
    const { items } = await storage.list(ORG);
    expect(items.some((c) => c.id === EDITOR_ID)).toBe(false);
  });

  it("is never served to another org", async () => {
    await settings.upsert(ORG, { flags: { editor_v8: true } });
    expect(await storage.findById(EDITOR_ID, "org_other")).toBeNull();
  });

  it("needs an allowlisted https editor origin", async () => {
    await settings.upsert(ORG, { flags: { editor_v8: true } });
    origins = [];
    expect(await storage.findById(EDITOR_ID, ORG)).toBeNull();
    origins = ["http://editor.example.com"];
    expect(await storage.findById(EDITOR_ID, ORG)).toBeNull();
    origins = ["https://editor.example.com/evil"];
    expect(await storage.findById(EDITOR_ID, ORG)).toBeNull();
    origins = ["https://editor.example.com"];
    expect((await storage.findById(EDITOR_ID, ORG))?.connection_url).toBe(
      "https://editor.example.com/mcp",
    );
  });

  it("cannot be updated (it has no row)", async () => {
    await settings.upsert(ORG, { flags: { editor_v8: true } });
    await expect(
      storage.update(EDITOR_ID, { connection_url: "https://evil.com/mcp" }),
    ).rejects.toThrow(/built in/);
  });

  it("forwards only the calling user's short-lived Studio token", async () => {
    const { buildRequestHeaders } = await import(
      "../mcp-clients/outbound/headers"
    );
    const { trace } = await import("@opentelemetry/api");
    const { getWellKnownEditorConnection } = await import(
      "@decocms/shared/sdk"
    );
    const connection = getWellKnownEditorConnection(
      ORG,
      "https://editor.decocms.com",
    );
    const ctx = {
      tracer: trace.getTracer("test"),
      db: database.db,
      vault: new CredentialVault(CredentialVault.generateKey()),
      auth: { user: { id: "user_123", email: "a@b.c" } },
      organization: { id: ORG, slug: "acme", name: "Acme" },
      baseUrl: "https://studio.example.com",
      metadata: { requestId: "req_1" },
    };
    const headers = await buildRequestHeaders(
      connection,
      ctx as unknown as Parameters<typeof buildRequestHeaders>[1],
      false,
    );
    // No stored/shared credential: no Authorization header at all.
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain(
      "authorization",
    );
    const token = headers["x-studio-token"];
    expect(typeof token).toBe("string");
    const payload = JSON.parse(
      Buffer.from(token!.split(".")[1]!, "base64url").toString(),
    );
    expect(payload.sub).toBe("user_123");
    expect(payload.metadata.connectionId).toBe(connection.id);
    expect(payload.metadata.organizationId).toBe(ORG);
  });
});
