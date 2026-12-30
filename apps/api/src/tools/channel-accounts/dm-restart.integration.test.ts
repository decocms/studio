/**
 * Real-Postgres coverage for starting a simulated founder's conversation with
 * Dex over, through the tool that runs it (CHANNELS_ACTION_CALL), in an
 * organization as provisioning leaves it. The channels worker is the boundary
 * replaced; a restart never calls it.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { rm } from "node:fs/promises";
import { channelAccountEmail } from "@decocms/shared/auth/bot-account";
import { conversationTriggerConfig } from "@decocms/shared/automations/channel-trigger";
import { sql } from "kysely";
import {
  getCachedBuiltinRoleStatements,
  resolveBuiltinRolePermission,
} from "@/auth/builtin-role-permission";
import { AccessControl } from "@/core/access-control";
import type { BoundAuthClient, StudioContext } from "@/core/studio-context";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { OrgFsNotFoundError } from "@/file-storage/org-fs";
import { getSettings, setGlobalSettings } from "@/settings";
import { createAutomationsStorage } from "@/storage/automations";
import { markProvisionalUser } from "@/storage/channel-account-takeover";
import { ChannelAccountStorage } from "@/storage/channel-accounts";
import { ChannelSegmentsStorage } from "@/storage/channel-segments";
import { ChannelsStorage } from "@/storage/channels";
import type { Permission } from "@/storage/types";
import { UserStorage } from "@/storage/user";
import { CHANNELS_ACTION_CALL, CHANNELS_ACTION_LIST } from "@/tools/channels";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import { CONVERSATIONAL_EVENT_TYPES } from "@/tools/channels/trigger-events";
import { virtualOriginExternalId } from "@/tools/channels/virtual";
import {
  DM_SOURCE_CONNECTION_ENV,
  dexDmChat,
  ensureDmAutomation,
} from "./dm-channel";

/** The organization that holds the founders' number, and who manages it. */
const NUMBER_ORG = "org_1";
const MANAGER = "user_1";
const DEX = "user_dex";
const NOTES = "dex/ficha.md";

describe("a simulated founder's conversation starting over (real Postgres)", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let segments: ChannelSegmentsStorage;
  let worker: ReturnType<typeof Bun.serve>;
  /** The founders' number's connection, and another number's beside it. */
  let number: string;
  let otherNumber: string;
  /** What the worker was asked. */
  const asked: string[] = [];
  const founderOrgs: string[] = [];
  const settings = getSettings();
  const source = process.env[DM_SOURCE_CONNECTION_ENV];

  beforeAll(async () => {
    worker = Bun.serve({
      port: 0,
      async fetch(req) {
        const { id, method } = (await req.json()) as {
          id: number;
          method: string;
        };
        asked.push(method);
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
      },
    });
    setGlobalSettings({
      ...settings,
      channelsWorkers: {
        whatsapp: { url: `http://127.0.0.1:${worker.port}`, token: "worker" },
      },
    });
    database = await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${DEX}, 'dex@deco.bot', true, 'Dex', now(), now())
    `.execute(database.db);
    channels = new ChannelsStorage(database.db);
    segments = new ChannelSegmentsStorage(database.db);
    const connect = async (externalId: string) => {
      const made = await channels.createConnection({
        organizationId: NUMBER_ORG,
        source: "whatsapp",
        externalId,
      });
      if (!made) throw new Error("connection not created");
      await channels.setSourceLink(NUMBER_ORG, made.connection.id, "admin");
      return made.connection.id;
    };
    number = await connect("restart-number");
    otherNumber = await connect("restart-other-number");
    process.env[DM_SOURCE_CONNECTION_ENV] = number;
  });

  beforeEach(() => {
    asked.length = 0;
  });

  afterAll(async () => {
    if (source === undefined) delete process.env[DM_SOURCE_CONNECTION_ENV];
    else process.env[DM_SOURCE_CONNECTION_ENV] = source;
    setGlobalSettings(settings);
    worker.stop(true);
    await closeTestPgDatabase(database);
    for (const org of founderOrgs) {
      await rm(`./data/assets/${org}`, { recursive: true, force: true });
    }
  });

  /** A request in the number's organization, by a member with `role`. */
  const request = (tool: string, role: string) =>
    ({
      auth: { user: { id: MANAGER, email: "manager@example.com", role } },
      organization: { id: NUMBER_ORG, slug: NUMBER_ORG, name: NUMBER_ORG },
      access: new AccessControl(
        MANAGER,
        tool,
        {
          hasPermission: async (requested: Permission) =>
            resolveBuiltinRolePermission(
              role,
              requested,
              getCachedBuiltinRoleStatements(),
            ) === "grant",
        } as unknown as BoundAuthClient,
        role,
        "self",
        undefined,
        NUMBER_ORG,
      ),
      storage: {
        channels,
        users: new UserStorage(database.db),
        channelAccounts: new ChannelAccountStorage(database.db),
        automations: createAutomationsStorage(database.db),
      },
      db: database.db,
    }) as unknown as StudioContext;

  /** Where the notes went; null when there were none. */
  const restart = async (
    chat: string,
    { role = "admin", connectionId = number } = {},
  ) => {
    const { result } = await CHANNELS_ACTION_CALL.handler(
      {
        connection_id: connectionId,
        tool: "restart_chat",
        arguments: { chat },
      },
      request("CHANNELS_ACTION_CALL", role),
    );
    return (result as { notes: string | null }).notes;
  };

  /** A founder in the organization provisioning makes for the phone, with
   *  the chat the worker opened there and Dex's notes. */
  const founder = async (phone: string) => {
    const { db } = database;
    const organizationId = `org_restart_${phone}`;
    const userId = `user_restart_${phone}`;
    const chat = `${phone}@s.whatsapp.net`;
    const account = { channel: "whatsapp", accountId: phone };
    founderOrgs.push(organizationId);
    await sql`
      INSERT INTO "organization" (id, name, slug, "createdAt")
      VALUES (${organizationId}, ${organizationId}, ${organizationId}, now())
    `.execute(db);
    await sql`
      INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
      VALUES (${userId}, ${channelAccountEmail("whatsapp", phone)}, false, 'Founder', now(), now())
    `.execute(db);
    await markProvisionalUser(db, userId, account);
    await db
      .insertInto("channel_accounts")
      .values({
        channel: account.channel,
        account_id: account.accountId,
        user_id: userId,
        organization_id: organizationId,
      })
      .execute();
    await channels.ensureConversation(NUMBER_ORG, number, {
      id: chat,
      kind: "direct",
    });
    const channel = await channels.createVirtualConnection({
      organizationId,
      source: "whatsapp",
      externalId: virtualOriginExternalId(number),
      createdBy: DEX,
      encryptedKey: "not-read-here",
      originId: number,
    });
    if (!channel) throw new Error("virtual connection not created");
    await ensureDmAutomation(db, {
      organizationId,
      dexId: DEX,
      connectionId: channel.id,
      account,
    });
    const trigger = (
      await createAutomationsStorage(db).findActiveChannelTriggers(
        organizationId,
        CONVERSATIONAL_EVENT_TYPES,
      )
    ).find((t) => t.connection_id === channel.id);
    const config =
      trigger && conversationTriggerConfig(trigger, CONVERSATIONAL_EVENT_TYPES);
    const firstChat = config?.thread_id;
    if (!trigger || !config || !firstChat) throw new Error("no trigger");
    await db
      .insertInto("threads")
      .values({
        id: firstChat,
        organization_id: organizationId,
        title: "WhatsApp",
        description: null,
        status: "completed",
        virtual_mcp_id: trigger.automation.virtual_mcp_id,
        hidden: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        created_by: DEX,
        updated_by: null,
      })
      .execute();
    const files = channelOrgFs(db, organizationId);
    const writeNotes = (text: string) =>
      files.write("home", NOTES, new TextEncoder().encode(text), {
        actor: DEX,
        contentType: "text/markdown",
      });
    await writeNotes("Site: example.com");

    return {
      organizationId,
      userId,
      chat,
      firstChat,
      connectionId: channel.id,
      writeNotes,
      /** A file's text; null when there is none. */
      read: async (path: string) => {
        try {
          return new TextDecoder().decode(await files.read("home", path));
        } catch (error) {
          if (error instanceof OrgFsNotFoundError) return null;
          throw error;
        }
      },
      /** The founder writes: the chat their message goes to. `workerChat`:
       *  the one the worker names with it, while it still does. */
      writes: async (
        messageId: string,
        {
          replyTo = null,
          workerChat = null,
        }: { replyTo?: string | null; workerChat?: string | null } = {},
      ) => {
        const placed = await segments.place(config.segmentation, {
          organizationId,
          automationId: trigger.automation_id,
          triggerId: trigger.id,
          connectionId: channel.id,
          conversationId: chat,
          messageId,
          authorId: chat,
          ts: new Date(),
          threadId: null,
          replyTo,
          topLevelThreads: false,
          adoptThreadId: firstChat,
          agentThreadId: workerChat,
        });
        if (!placed.placed) throw new Error(`not placed: ${placed.why}`);
        const { segmentId } = placed;
        const segment = await segments.turnSegment(segmentId);
        return { segmentId, thread: segment?.threadId ?? null };
      },
      /** The organization's chats, oldest first. */
      chats: () =>
        db
          .selectFrom("threads")
          .select(["id", "status", "created_by"])
          .where("organization_id", "=", organizationId)
          .orderBy("created_at")
          .execute(),
      setStatus: (status: "in_progress" | "completed") =>
        db
          .updateTable("threads")
          .set({ status, updated_at: new Date().toISOString() })
          .where("id", "=", firstChat)
          .execute(),
    };
  };

  it("the next message opens a new chat with none of Dex's notes; the old chat and the notes stay", async () => {
    const one = await founder("550000000001");
    const before = await one.writes("m-1");
    expect(before.thread).toBe(one.firstChat);

    const notes = await restart(one.chat);
    expect(asked).toEqual([]);
    expect(await one.read(NOTES)).toBeNull();
    expect(notes).toMatch(/^dex\/ficha-arquivo-.+\.md$/);
    expect(await one.read(notes ?? "")).toBe("Site: example.com");

    // Also a reply to a message from before, and while the worker still
    // names the old chat.
    const after = await one.writes("m-2", { replyTo: "m-1" });
    expect(after.thread).not.toBe(one.firstChat);
    const named = await one.writes("m-3", { workerChat: one.firstChat });
    expect(named.thread).toBe(after.thread);
    const done = { status: "completed" as const, created_by: DEX };
    expect(await one.chats()).toEqual([
      { id: one.firstChat, ...done },
      { id: after.thread ?? "", ...done },
    ]);

    // Nothing left to run on the old chat answers the founder: neither a
    // turn not delivered yet nor a failed one waiting to run again.
    expect(await segments.turnSegment(before.segmentId)).toBeNull();
    expect(await dexDmChat(database.db, DEX, one.firstChat)).toBeNull();
    expect((await dexDmChat(database.db, DEX, after.thread ?? ""))?.to).toEqual(
      {
        organizationId: one.organizationId,
        connectionId: one.connectionId,
        conversationId: one.chat,
      },
    );
  });

  it("starts over as often as asked, also before the founder writes, and keeps every file of notes", async () => {
    const one = await founder("550000000002");
    const first = await restart(one.chat);
    expect(await restart(one.chat)).toBeNull();
    const { thread } = await one.writes("m-1");
    expect(thread).not.toBe(one.firstChat);

    await one.writeNotes("Site: example.org");
    const second = await restart(one.chat);
    expect((await one.writes("m-2")).thread).not.toBe(thread);
    expect(await one.read(first ?? "")).toBe("Site: example.com");
    expect(await one.read(second ?? "")).toBe("Site: example.org");
  });

  it("leaves another founder's conversation as it is", async () => {
    const one = await founder("550000000003");
    const other = await founder("5500900000003");
    await other.writes("m-1");
    await restart(one.chat);
    expect((await other.writes("m-2")).thread).toBe(other.firstChat);
    expect(await other.read(NOTES)).toBe("Site: example.com");
  });

  it("waits for a run of Dex's still going in the chat, changing nothing", async () => {
    const one = await founder("550000000004");
    await one.writes("m-1");
    await one.setStatus("in_progress");
    await expect(restart(one.chat)).rejects.toThrow("Dex is still working");
    expect((await one.writes("m-2")).thread).toBe(one.firstChat);
    expect(await one.chats()).toHaveLength(1);
    expect(await one.read(NOTES)).toBe("Site: example.com");

    await one.setStatus("completed");
    await restart(one.chat);
    expect((await one.writes("m-3")).thread).not.toBe(one.firstChat);
  });

  it("changes nothing when the notes can't be moved", async () => {
    const one = await founder("550000000006");
    await one.writes("m-1");
    // Listed, but gone from the storage.
    await rm(`./data/assets/${one.organizationId}`, { recursive: true });
    await expect(restart(one.chat)).rejects.toThrow("ENOENT");
    expect((await one.writes("m-2")).thread).toBe(one.firstChat);
    expect(await one.chats()).toHaveLength(1);
  });

  it("refuses a person's phone, an organization someone took over, another number, and who doesn't manage the number", async () => {
    const person = await founder("15550000001");
    await expect(restart(person.chat)).rejects.toThrow("doesn't reach 'chat'");

    const one = await founder("550000000005");
    await expect(restart(one.chat, { role: "user" })).rejects.toThrow(
      "Access denied",
    );
    await channels.ensureConversation(NUMBER_ORG, otherNumber, {
      id: one.chat,
      kind: "direct",
    });
    await expect(
      restart(one.chat, { connectionId: otherNumber }),
    ).rejects.toThrow("Dex doesn't answer that conversation");

    await sql`
      INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
      VALUES ('acc_restart', ${one.userId}, 'credential', ${one.userId}, 'x', now(), now())
    `.execute(database.db);
    await expect(restart(one.chat)).rejects.toThrow(
      "Only a simulated founder's conversation starts over",
    );

    for (const founder of [person, one]) {
      expect((await founder.writes("m-1")).thread).toBe(founder.firstChat);
      expect(await founder.read(NOTES)).toBe("Site: example.com");
    }
  });

  it("is listed on the founders' number only", async () => {
    const listed = async (connectionId: string) =>
      (
        await CHANNELS_ACTION_LIST.handler(
          { connection_id: connectionId },
          request("CHANNELS_ACTION_LIST", "admin"),
        )
      ).actions.map((a) => a.name);
    expect(await listed(number)).toEqual(["restart_chat"]);
    expect(await listed(otherNumber)).toEqual([]);
  });
});
