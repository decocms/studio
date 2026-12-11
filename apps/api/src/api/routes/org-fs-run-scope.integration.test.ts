/**
 * Org filesystem routes under a conversation-scoped run key — integration
 * tier. Same harness as `org-fs.integration.test.ts` (real router, real
 * `resolveOrgFromPath`, real OrgFs over Postgres + DevObjectStorage, real
 * channels storage), with the caller's API key carrying a signed `runScope`.
 *
 * Local run (no S3 env → DevObjectStorage):
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres \
 *     bun test apps/api/src/api/routes/org-fs-run-scope.integration.test.ts
 */

import { rmSync } from "node:fs";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { Hono } from "hono";
import { sql } from "kysely";
import { conversationMemoryDir } from "../../channel-dispatch/conversation-card";
import { mintRunScopeGrant } from "../../core/run-scope";
import type { StudioContext } from "../../core/studio-context";
import type { StudioDatabase } from "../../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
} from "../../database/test-db-pg";
import { ChannelsStorage } from "../../storage/channels";
import { OrgFsEntryStorage } from "../../storage/org-fs";
import { OrgRepoSyncStorage } from "../../storage/org-repo-syncs";
import {
  OrgScopedThreadStorage,
  SqlThreadStorage,
} from "../../storage/threads";
import { channelMediaDir } from "../../tools/channels/hub-media";
import { resolveOrgFromPath } from "../middleware/resolve-org-from-path";
import { createOrgFsRoutes } from "./org-fs";

const ORG = "org_fs_scope";
const SLUG = "fsscope";
const USER = "user_fs_scope";
const ASSETS_DIR = `./data/assets/${ORG}`;
const BASE = `/api/${SLUG}/fs`;
const THREAD = "0b6c3f5e-6f1d-4c2a-9d3e-1a2b3c4d5e6f";
const OTHER_THREAD = "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f";
const CONV = "conv_1@g.us";
const OTHER_CONV = "conv_2@g.us";

type Variables = { studioContext: StudioContext };
type Auth = StudioContext["auth"];

function buildApp(db: StudioDatabase, auth: Auth) {
  const app = new Hono<{ Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("studioContext", {
      auth,
      db: db.db,
      baseUrl: "http://test",
      access: {
        setOrganizationId: () => {},
        setRole: () => {},
        check: async () => {},
      },
      storage: {
        threads: new OrgScopedThreadStorage(new SqlThreadStorage(db.db), ORG),
        asyncResearchJobs: { setOrganizationId: () => {} },
        orgFsEntries: new OrgFsEntryStorage(db.db),
        orgRepoSyncs: new OrgRepoSyncStorage(db.db),
        channels: new ChannelsStorage(db.db),
      },
      objectStorage: null,
      orgFs: null,
    } as unknown as StudioContext);
    await next();
  });
  app.use("/api/:org/*", resolveOrgFromPath);
  app.route("/api/:org/fs", createOrgFsRoutes());
  return app;
}

async function seed(db: StudioDatabase) {
  const now = new Date().toISOString();
  await sql`
    INSERT INTO "organization" (id, name, slug, "createdAt")
    VALUES (${ORG}, ${ORG}, ${SLUG}, ${now})
  `.execute(db.db);
  await sql`
    INSERT INTO "user" (id, email, name, "emailVerified", "createdAt", "updatedAt")
    VALUES (${USER}, ${USER + "@test.com"}, 'U', false, ${now}, ${now})
  `.execute(db.db);
  await sql`
    INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
    VALUES (${`mem_${USER}`}, ${USER}, ${ORG}, 'member', ${now})
  `.execute(db.db);
}

describe("org-fs routes under a run's conversation scope (integration)", () => {
  let db: StudioDatabase;
  let open: Hono<{ Variables: Variables }>;
  let scoped: Hono<{ Variables: Variables }>;
  let connectionId: string;
  let media: string;
  let otherMedia: string;
  let memory: string;
  let otherMemory: string;

  const keyAuth = (metadata: Record<string, unknown>): Auth => ({
    user: { id: USER },
    apiKey: { id: "key_1", name: "run", userId: USER, metadata },
    boundThreadId: THREAD,
  });

  const req = (
    app: Hono<{ Variables: Variables }>,
    route: string,
    volume: string,
    path: string,
    init?: RequestInit,
  ) =>
    app.request(
      `${BASE}/${volume}/${route}?path=${encodeURIComponent(path)}`,
      init,
    );
  const read = (app: Hono<{ Variables: Variables }>, v: string, p: string) =>
    req(app, "read", v, p);
  const stat = (app: Hono<{ Variables: Variables }>, v: string, p: string) =>
    req(app, "stat", v, p);
  const put = (
    app: Hono<{ Variables: Variables }>,
    v: string,
    p: string,
    body = "x",
  ) => req(app, "file", v, p, { method: "PUT", body });
  const del = (app: Hono<{ Variables: Variables }>, v: string, p: string) =>
    req(app, "file", v, p, { method: "DELETE" });
  const mkdir = (app: Hono<{ Variables: Variables }>, v: string, p: string) =>
    req(app, "dir", v, p, { method: "POST" });
  const move = (
    app: Hono<{ Variables: Variables }>,
    v: string,
    from: string,
    to: string,
  ) =>
    app.request(`${BASE}/${v}/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from, to }),
    });
  const list = async (
    app: Hono<{ Variables: Variables }>,
    v: string,
    p: string,
  ): Promise<string[]> => {
    const res = await req(app, "list", v, p);
    expect(res.status).toBe(200);
    const { entries } = await res.json();
    return entries.map((e: { path: string }) => e.path).sort();
  };

  beforeAll(async () => {
    db = await connectTestPgDatabase();
  });

  beforeEach(async () => {
    await resetTestPgDatabase(db);
    await seed(db);
    rmSync(ASSETS_DIR, { recursive: true, force: true });
    const created = await new ChannelsStorage(db.db).createConnection({
      organizationId: ORG,
      source: "whatsapp",
      externalId: "bot_1",
    });
    connectionId = created!.connection.id;
    media = channelMediaDir("whatsapp", CONV, "msg_1")!;
    otherMedia = channelMediaDir("whatsapp", OTHER_CONV, "msg_1")!;
    memory = conversationMemoryDir(connectionId, CONV);
    otherMemory = conversationMemoryDir(connectionId, OTHER_CONV);

    open = buildApp(db, { user: { id: USER } });
    for (const [volume, path] of [
      ["home", `${media}/a.png`],
      ["home", `${otherMedia}/b.png`],
      ["home", "channels/avatars/whatsapp/person_1"],
      ["home", `${memory}/MEMORY.md`],
      ["home", `${otherMemory}/MEMORY.md`],
      ["home", `users/${USER}/MEMORY.md`],
      ["home", "dex/override.md"],
      ["home", "notes/shared.md"],
      ["outputs", `${THREAD}/report.md`],
      ["outputs", `${OTHER_THREAD}/report.md`],
      ["uploads", `${THREAD}/in.png`],
      ["uploads", `${OTHER_THREAD}/in.png`],
    ] as const) {
      expect((await put(open, volume, path)).status).toBe(200);
    }
    scoped = buildApp(
      db,
      keyAuth({
        runScope: mintRunScopeGrant(
          {
            conversations: [{ connectionId, conversationId: CONV }],
            canSend: true,
          },
          ORG,
          Date.now() + 60_000,
        ),
      }),
    );
  });

  afterAll(async () => {
    rmSync(ASSETS_DIR, { recursive: true, force: true });
    if (db) await closeTestPgDatabase(db);
  });

  it("lists only the scope's conversations under channels and dex/conversations", async () => {
    expect(await list(scoped, "home", "")).toEqual([
      "channels",
      "dex",
      "notes",
    ]);
    expect(await list(scoped, "home", "channels")).toEqual(["channels/media"]);
    expect(await list(scoped, "home", "channels/media/whatsapp")).toEqual([
      media.split("/").slice(0, 4).join("/"),
    ]);
    expect(await list(scoped, "home", "dex/conversations")).toEqual([memory]);
    expect(await list(scoped, "home", "dex")).toEqual([
      "dex/conversations",
      "dex/override.md",
    ]);
  });

  it("reads and writes the scope's own media and memory", async () => {
    expect((await read(scoped, "home", `${media}/a.png`)).status).toBe(200);
    expect((await stat(scoped, "home", `${media}/a.png`)).status).toBe(200);
    expect((await read(scoped, "home", `${memory}/MEMORY.md`)).status).toBe(
      200,
    );
    expect((await put(scoped, "home", `${memory}/MEMORY.md`, "y")).status).toBe(
      200,
    );
    expect((await put(scoped, "home", `${media}/c.png`)).status).toBe(200);
    expect(
      (await move(scoped, "home", `${media}/c.png`, `${media}/d.png`)).status,
    ).toBe(200);
    expect((await del(scoped, "home", `${media}/d.png`)).status).toBe(200);
  });

  it("answers not found for another conversation's media, memory and the avatars", async () => {
    for (const path of [
      `${otherMedia}/b.png`,
      otherMedia,
      `${otherMemory}/MEMORY.md`,
      otherMemory,
      "channels/avatars/whatsapp/person_1",
      `users/${USER}/MEMORY.md`,
    ]) {
      expect((await read(scoped, "home", path)).status).toBe(404);
      expect((await stat(scoped, "home", path)).status).toBe(404);
      expect((await req(scoped, "list", "home", path)).status).toBe(404);
      expect((await put(scoped, "home", path)).status).toBe(404);
      expect((await del(scoped, "home", path)).status).toBe(404);
      expect((await mkdir(scoped, "home", `${path}/x`)).status).toBe(404);
    }
    // Into and out of another conversation's folder alike.
    expect(
      (await move(scoped, "home", `${otherMedia}/b.png`, `${media}/b.png`))
        .status,
    ).toBe(404);
    expect(
      (await move(scoped, "home", `${media}/a.png`, `${otherMedia}/a.png`))
        .status,
    ).toBe(404);
    // A percent-encoded slash is the same path to the filesystem.
    expect(
      (await read(scoped, "home", `${otherMedia}/b.png`.replaceAll("/", "%2F")))
        .status,
    ).toBe(404);
    // Untouched for everyone else.
    expect((await read(open, "home", `${otherMedia}/b.png`)).status).toBe(200);
    expect((await read(open, "home", `${otherMemory}/MEMORY.md`)).status).toBe(
      200,
    );
  });

  it("refuses to delete or move a folder that holds other conversations", async () => {
    for (const path of ["", "dex", "dex/conversations", "channels/media"]) {
      expect((await del(scoped, "home", path)).status).toBe(403);
    }
    expect((await move(scoped, "home", "dex", "dex2")).status).toBe(403);
    expect((await stat(open, "home", `${otherMemory}/MEMORY.md`)).status).toBe(
      200,
    );
  });

  it("keeps the rest of home as it was: readable and writable", async () => {
    expect((await read(scoped, "home", "dex/override.md")).status).toBe(200);
    expect((await put(scoped, "home", "dex/override.md", "z")).status).toBe(
      200,
    );
    expect((await put(scoped, "home", "charts/c.png")).status).toBe(200);
    expect(
      (await move(scoped, "home", "charts/c.png", "notes/c.png")).status,
    ).toBe(200);
    expect((await del(scoped, "home", "notes/c.png")).status).toBe(200);
  });

  it("reaches only its own thread in outputs and uploads", async () => {
    for (const [volume, file] of [
      ["outputs", "report.md"],
      ["uploads", "in.png"],
    ] as const) {
      expect(await list(scoped, volume, "")).toEqual([THREAD]);
      expect((await read(scoped, volume, `${THREAD}/${file}`)).status).toBe(
        200,
      );
      expect((await put(scoped, volume, `${THREAD}/new.md`)).status).toBe(200);
      for (const path of [`${OTHER_THREAD}/${file}`, OTHER_THREAD]) {
        expect((await read(scoped, volume, path)).status).toBe(404);
        expect((await stat(scoped, volume, path)).status).toBe(404);
        expect((await put(scoped, volume, path)).status).toBe(404);
        expect((await del(scoped, volume, path)).status).toBe(404);
      }
      expect((await del(scoped, volume, "")).status).toBe(403);
      expect((await list(open, volume, "")).length).toBe(2);
    }
  });

  it("drops other conversations' files from the change feed, files, recent and search", async () => {
    const changes = await (
      await scoped.request(`${BASE}/home/changes?since=0`)
    ).json();
    const changed = changes.entries.map((e: { path: string }) => e.path);
    expect(changed).toContain(`${media}/a.png`);
    expect(changed).toContain("dex/override.md");
    expect(changed).not.toContain(`${otherMedia}/b.png`);
    expect(changed).not.toContain(`${otherMemory}/MEMORY.md`);
    expect(changed).not.toContain(`users/${USER}/MEMORY.md`);

    const files = await (await scoped.request(`${BASE}/outputs/files`)).json();
    expect(files.entries.map((e: { path: string }) => e.path)).toEqual([
      `${THREAD}/report.md`,
    ]);

    const recent = await (await scoped.request(`${BASE}/recent`)).json();
    const recentPaths = recent.entries.map(
      (e: { volume: string; path: string }) => `${e.volume}:${e.path}`,
    );
    expect(recentPaths).toContain(`home:${media}/a.png`);
    expect(recentPaths).not.toContain(`home:${otherMedia}/b.png`);
    expect(recentPaths).not.toContain(`outputs:${OTHER_THREAD}/report.md`);

    const search = await (
      await scoped.request(`${BASE}/search?q=MEMORY`)
    ).json();
    expect(search.entries.map((e: { path: string }) => e.path)).toEqual([
      `${memory}/MEMORY.md`,
    ]);
  });

  it("an unsigned scope narrows to nothing, never to what it names", async () => {
    const forged = buildApp(
      db,
      keyAuth({ runScope: `${btoa("{}")}.not-a-signature` }),
    );
    expect((await read(forged, "home", `${media}/a.png`)).status).toBe(404);
    expect((await read(forged, "home", `${memory}/MEMORY.md`)).status).toBe(
      404,
    );
    expect((await read(forged, "home", "dex/override.md")).status).toBe(200);
  });

  it("a key with no run scope reaches everything, as today", async () => {
    const unscoped = buildApp(db, keyAuth({ organization: { id: ORG } }));
    expect(await list(unscoped, "home", "")).toEqual([
      "channels",
      "dex",
      "notes",
      "users",
    ]);
    expect(await list(unscoped, "home", "dex/conversations")).toEqual(
      [memory, otherMemory].sort(),
    );
    for (const [volume, path] of [
      ["home", `${otherMedia}/b.png`],
      ["home", `${otherMemory}/MEMORY.md`],
      ["home", "channels/avatars/whatsapp/person_1"],
      ["home", `users/${USER}/MEMORY.md`],
      ["outputs", `${OTHER_THREAD}/report.md`],
      ["uploads", `${OTHER_THREAD}/in.png`],
    ] as const) {
      expect((await read(unscoped, volume, path)).status).toBe(200);
    }
    expect(
      (await put(unscoped, "home", `${otherMemory}/MEMORY.md`)).status,
    ).toBe(200);
    expect((await del(unscoped, "outputs", OTHER_THREAD)).status).toBe(200);
  });
});
