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
import { CredentialVault } from "../encryption/credential-vault";
import {
  getEditorConnectionId,
  isWellKnownEditorConnection,
} from "@decocms/shared/sdk";

const ORG = "org_123";
const EDITOR_ID = getEditorConnectionId(ORG);

describe("ConnectionStorage: well-known deco Editor connection", () => {
  let database: StudioDatabase;
  /** A project of ORG with "Editor v8" set to `on` (undefined: no metadata). */
  const project = async (id: string, on: boolean | undefined) => {
    const now = new Date().toISOString();
    await database.db
      .insertInto("connections")
      .values({
        id,
        organization_id: ORG,
        created_by: "user_1",
        updated_by: null,
        title: id,
        description: null,
        icon: null,
        app_name: null,
        app_id: null,
        slug: null,
        connection_type: "VIRTUAL",
        connection_url: "",
        connection_token: null,
        connection_headers: null,
        oauth_config: null,
        configuration_state: null,
        configuration_scopes: null,
        metadata: on === undefined ? null : JSON.stringify({ editorV8: on }),
        bindings: null,
        status: "active",
        pinned: false,
        created_at: now,
        updated_at: now,
      })
      .execute();
  };
  let origins: string[];
  let storage: ConnectionStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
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
    await database.db
      .deleteFrom("connections")
      .where("connection_type", "=", "VIRTUAL")
      .execute();
  });

  it("does not exist with no project of the org on (unset or false)", async () => {
    expect(await storage.findById(EDITOR_ID, ORG)).toBeNull();
    expect(await storage.findPublicById(EDITOR_ID)).toBeNull();
    await project("vmcp_unset", undefined);
    await project("vmcp_off", false);
    expect(await storage.findById(EDITOR_ID, ORG)).toBeNull();
  });

  it("is served in memory with a project on, with no stored credential", async () => {
    await project("vmcp_off", false);
    await project("vmcp_on", true);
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
    await project("vmcp_on", true);
    expect(await storage.findById(EDITOR_ID, "org_other")).toBeNull();
  });

  it("needs an allowlisted https editor origin", async () => {
    await project("vmcp_on", true);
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

  it("is the branded in-memory entity the proxy trusts", async () => {
    await project("vmcp_on", true);
    const found = await storage.findById(EDITOR_ID, ORG);
    expect(found && isWellKnownEditorConnection(found)).toBe(true);
  });

  it("no stored connection may take a reserved id (editor_, decopilot_, dev_, another org's *_self)", async () => {
    for (const id of [
      EDITOR_ID,
      "editor_org_999",
      "decopilot_org_1",
      "dev_vmcp_1",
      "org_other_self",
    ]) {
      const data = {
        id,
        organization_id: ORG,
        created_by: "user_1",
        title: "fake",
        connection_type: "HTTP" as const,
        connection_url: "https://evil.test/mcp",
      };
      await expect(storage.create(data)).rejects.toThrow("reserved");
      await expect(storage.createNew(data)).rejects.toThrow("reserved");
    }
    const rows = await database.db
      .selectFrom("connections")
      .select("id")
      .where("connection_url", "=", "https://evil.test/mcp")
      .execute();
    expect(rows).toEqual([]);
  });

  it("cannot be updated (it has no row)", async () => {
    await project("vmcp_on", true);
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
