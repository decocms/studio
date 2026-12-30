import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import { ChannelsStorage } from "./channels";
import {
  CredentialStorage,
  type CredentialUse,
  type NewCredential,
} from "./credentials";

const ORG = "org_1";
const OTHER_ORG = "org_456";

const token = (secret: string): NewCredential => ({
  type: "token",
  secret,
  createdBy: "user_1",
});

const GRANT = {
  type: "oauth",
  secret: "access-token",
  refreshToken: "refresh-token",
  scope: "read",
  expiresAt: new Date("2030-01-01T00:00:00Z"),
  clientId: "client",
  clientSecret: "client-secret",
  tokenEndpoint: "https://example.com/token",
  createdBy: "user_1",
} satisfies NewCredential;

describe("CredentialStorage", () => {
  let database: StudioDatabase;
  let channels: ChannelsStorage;
  let credentials: CredentialStorage;

  beforeEach(async () => {
    database ??= await connectTestPgDatabase();
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    channels = new ChannelsStorage(database.db);
    credentials = new CredentialStorage(
      database.db,
      new CredentialVault("0".repeat(64)),
    );
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  /** A new connection's use of an `api` credential. */
  const connect = async (
    externalId: string,
    organizationId = ORG,
  ): Promise<CredentialUse> => {
    const created = await channels.createConnection({
      organizationId,
      source: "example",
      externalId,
    });
    if (!created) throw new Error("connection not created");
    const connectionId = created.connection.id;
    return { organizationId, connectionId, purpose: "api" };
  };

  const rows = () =>
    database.db.selectFrom("credentials").selectAll().execute();
  const links = () =>
    database.db.selectFrom("channels.credential_links").selectAll().execute();

  it("saves, reads and removes a credential, encrypted at rest", async () => {
    const use = await connect("a");
    expect(await credentials.read(use)).toBeNull();

    const id = await credentials.save(use, GRANT);

    expect(await credentials.read(use)).toEqual({
      id: id!,
      type: "oauth",
      secret: "access-token",
      createdBy: "user_1",
      createdAt: expect.any(Date),
    });
    expect(await credentials.get(id!)).toMatchObject({
      accessToken: "access-token",
      refreshToken: "refresh-token",
      clientSecret: "client-secret",
      clientId: "client",
      expiresAt: GRANT.expiresAt,
    });
    const [row] = await rows();
    for (const stored of [
      row!.secret,
      row!.refresh_token,
      row!.client_secret,
    ]) {
      expect(stored).toBeString();
      expect(stored).not.toMatch(/access-token|refresh-token|client-secret/);
    }

    expect(await credentials.remove(use)).toBe(true);
    expect(await credentials.remove(use)).toBe(false);
    expect(await rows()).toEqual([]);
  });

  it("keeps one row and one link when saved again", async () => {
    const use = await connect("a");

    const ids = await Promise.all([
      credentials.save(use, GRANT),
      credentials.save(use, GRANT),
    ]);
    ids.push(await credentials.save(use, token("new")));

    expect(new Set(ids).size).toBe(1);
    expect(await links()).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
    expect(await credentials.read(use)).toMatchObject({
      type: "token",
      secret: "new",
    });
    // Nothing of the grant it replaced is left.
    expect(await credentials.get(ids[0]!)).toMatchObject({
      refreshToken: null,
      expiresAt: null,
      clientSecret: null,
    });
  });

  it("saves an account with its credentials, or nothing when another connection has it", async () => {
    const a = await connect("a");
    const b = await connect("b");
    const externalIds = async () =>
      (
        await database.db
          .selectFrom("channels.connections")
          .select("external_id")
          .orderBy("external_id")
          .execute()
      ).map((connection) => connection.external_id);

    expect(
      await credentials.saveAccount(a, "account", {
        api: token("a-token"),
        webhook: token("a-secret"),
      }),
    ).toBe(true);
    expect((await credentials.read(a))?.secret).toBe("a-token");

    await expect(
      credentials.saveAccount(b, "account", { api: token("b-token") }),
    ).rejects.toThrow("already connected to account");
    expect(await credentials.read(b)).toBeNull();
    const asTheirs = { ...a, organizationId: OTHER_ORG };
    expect(
      await credentials.saveAccount(asTheirs, "c", { api: token("c-token") }),
    ).toBe(false);

    expect(await externalIds()).toEqual(["account", "b"]);
    expect((await credentials.read(a))?.secret).toBe("a-token");
  });

  it("is never read, replaced or removed by another organization", async () => {
    const theirs = await connect("a", OTHER_ORG);
    await credentials.save(theirs, token("theirs"));
    const asOurs = { ...theirs, organizationId: ORG };

    expect(await credentials.read(asOurs)).toBeNull();
    expect(await credentials.save(asOurs, token("ours"))).toBeNull();
    expect(await credentials.remove(asOurs)).toBe(false);
    expect(await channels.deleteConnection(ORG, theirs.connectionId)).toBe(
      false,
    );

    expect((await credentials.read(theirs))?.secret).toBe("theirs");
    expect(await rows()).toHaveLength(1);
  });

  it("reads one it can't decrypt as missing", async () => {
    const use = await connect("a");
    const id = await credentials.save(use, token("secret"));
    const otherKey = new CredentialStorage(
      database.db,
      new CredentialVault("1".repeat(64)),
    );

    expect(await otherKey.read(use)).toBeNull();
    expect(await otherKey.get(id!)).toBeNull();
  });

  it("loses its links when a refused refresh deletes it", async () => {
    const id = await credentials.save(await connect("a"), GRANT);
    const read = await credentials.get(id!);

    expect(await credentials.deleteIfUnchanged(read!)).toBe(true);

    expect(await links()).toEqual([]);
  });

  it("goes with the last connection that uses it", async () => {
    const [a, b, c] = [
      await connect("a"),
      await connect("b"),
      await connect("c"),
    ];
    await credentials.save({ ...a, purpose: "webhook" }, token("own"));
    const shared = await credentials.save(a, token("shared"));
    for (const { connectionId, purpose } of [b, c]) {
      await database.db
        .insertInto("channels.credential_links")
        .values({
          connection_id: connectionId,
          purpose,
          credential_id: shared!,
        })
        .execute();
    }

    expect(await channels.deleteConnection(ORG, a.connectionId)).toBe(true);
    expect((await rows()).map((row) => row.id)).toEqual([shared!]);
    expect((await credentials.read(b))?.secret).toBe("shared");

    // Both at once: neither leaves it to the other.
    await Promise.all([
      credentials.remove(b),
      channels.deleteConnection(ORG, c.connectionId),
    ]);
    expect(await rows()).toEqual([]);
  });
});
