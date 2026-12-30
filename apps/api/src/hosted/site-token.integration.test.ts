/** Issuing against real Postgres: concurrent issues all stay on record. */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { KyselyKVStorage } from "../storage/kv";
import { createSiteTokens, importSigningKey } from "./site-token";

const ORG = "org_1";
const BY = { userId: "user_1", method: "session" };

describe("site tokens in Postgres", () => {
  let database: StudioDatabase;
  let kv: KyselyKVStorage;
  const pkcs8 = generateKeyPairSync("ed25519")
    .privateKey.export({ format: "der", type: "pkcs8" })
    .toString("base64");

  beforeAll(async () => {
    database = await connectTestPgDatabase();
  });
  afterAll(async () => {
    await closeTestPgDatabase(database);
  });
  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    kv = new KyselyKVStorage(database.db);
  });

  const tokens = () =>
    createSiteTokens({ kv, signingKey: () => importSigningKey(pkcs8) });

  it("keeps every token and pair issued at once, on a site with none and one with old records", async () => {
    const old = { kid: "old", iat: 1_760_000_000 };
    await kv.set(ORG, "site-tokens:used", { tokens: [old] });
    for (const [site, before] of [
      ["fresh", []],
      ["used", [old]],
    ] as const) {
      const issued = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          i % 2
            ? tokens().issue(ORG, site, BY)
            : tokens().issuePair(ORG, site, "s42", BY),
        ),
      );
      const listed = await tokens().list(ORG, site);
      expect(listed).toHaveLength(20 + before.length);
      expect(listed.slice(0, before.length)).toEqual([...before]);
      const byKid = (a: { kid: string }, b: { kid: string }) =>
        a.kid < b.kid ? -1 : 1;
      expect(listed.slice(before.length).sort(byKid)).toEqual(
        issued.map((i) => i.record).sort(byKid),
      );
    }
    const stored = await kv.get(ORG, "site-tokens:fresh");
    expect(stored?.tokens).toContainEqual(
      expect.objectContaining({ issuedBy: BY }),
    );
  });

  it("keeps sites and organizations apart", async () => {
    await Promise.all([
      tokens().issue(ORG, "a", BY),
      tokens().issue(ORG, "b", BY),
      tokens().issue("org_123", "a", BY),
    ]);
    expect(await tokens().list(ORG, "a")).toHaveLength(1);
    expect(await tokens().list(ORG, "b")).toHaveLength(1);
    expect(await tokens().list("org_123", "a")).toHaveLength(1);
  });
});
