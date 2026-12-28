/**
 * Several API pods refreshing one grant at the same time, through the real
 * workflow (real Postgres, real DBOS).
 *
 * Each "pod" is its own copy of the token-refresh module (so its in-memory
 * maps are not shared) with its own connection pool and DBOS client. The token
 * endpoint is a local server that rotates refresh tokens: a used one gets
 * `invalid_grant`.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { sql } from "kysely";
import { closeDatabase, getDb, type StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { buildDbosConfig } from "../dbos/config";
import { OAUTH_REFRESH_QUEUE } from "../dispatch-queue/queue-names";
import { CredentialVault } from "../encryption/credential-vault";
import { getSettings, setGlobalSettings } from "../settings";
import { ChannelsStorage } from "../storage/channels";
import { ConnectionStorage } from "../storage/connection";
import { CredentialStorage, type CredentialUse } from "../storage/credentials";
import {
  type DownstreamTokenData,
  DownstreamTokenStorage,
} from "../storage/downstream-token";
import { GitProviderAccountCredentialStorage } from "../storage/git-provider-account-credentials";
import { GitProviderAccountStorage } from "../storage/git-provider-accounts";
import {
  createGrantRefreshStarter,
  registerTokenRefreshWorkflow,
} from "./dbos-token-refresh";

type TokenRefresh = typeof import("./token-refresh");
type Store =
  | DownstreamTokenStorage
  | GitProviderAccountCredentialStorage
  | ChannelGrantStorage;

interface Pod {
  database: StudioDatabase;
  refresh: TokenRefresh;
}

const CONNECTION_ID = "conn_pods";
/** The key the workflow uses. */
const vault = new CredentialVault(getSettings().encryptionKey);

let podA: Pod;
let podB: Pod;
/** Waits only a moment for a refresh. */
let impatientPod: Pod;
let accountId: string;
let channelUse: CredentialUse;
let credentialId = "";

/** The shared store, whose grants are saved and removed by who uses them. */
class ChannelGrantStorage extends CredentialStorage {
  async upsert({ accessToken: secret, ...grant }: DownstreamTokenData) {
    const id = await this.save(channelUse, {
      ...grant,
      type: "oauth",
      secret,
      createdBy: null,
    });
    credentialId = id!;
  }
  async delete(_credentialId: string) {
    await this.remove(channelUse);
  }
}

/** Bun keys its module registry by specifier, so each name gets its own maps. */
async function startPod(name: string, waitMs?: number): Promise<Pod> {
  const database = await connectTestPgDatabase();
  const specifier = `./token-refresh?pod=${name}`;
  const refresh = (await import(specifier)) as TokenRefresh;
  refresh.setGrantRefreshStarter(
    await createGrantRefreshStarter(database.pool, waitMs),
  );
  return { database, refresh };
}

registerTokenRefreshWorkflow();

/** What the next `callInStep` does inside its step, as an agent run would. */
let inStep: () => Promise<unknown>;
const callInStep = DBOS.registerWorkflow(
  () => DBOS.runStep(() => inStep(), { name: "inStep" }),
  { name: "testTokenRefreshInStep" },
);

function rotatingProvider() {
  let current = "refresh-0";
  let issued = 0;
  const requests: string[] = [];
  /** Runs while the provider is still answering, before it checks the token. */
  let onRequest: (attempt: number) => Promise<void> | void = () => {};
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const presented =
        new URLSearchParams(await request.text()).get("refresh_token") ?? "";
      requests.push(presented);
      const attempt = requests.length;
      // Rotate on arrival, like a provider that commits before it answers.
      const accepted = presented === current;
      if (accepted) current = `refresh-${++issued}`;
      const answer = { access: `access-${issued}`, refresh: current };
      await onRequest(attempt);
      if (!accepted) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({
        access_token: answer.access,
        refresh_token: answer.refresh,
        expires_in: 3600,
      });
    },
  });
  return {
    tokenEndpoint: `http://localhost:${server.port}/token`,
    requests,
    accept: (refreshToken: string) => {
      current = refreshToken;
    },
    onRequest: (hook: typeof onRequest) => {
      onRequest = hook;
    },
    /** Leave the first request unanswered until `answer` is called. */
    holdFirstRequest: () => {
      const received = Promise.withResolvers<void>();
      const answered = Promise.withResolvers<void>();
      onRequest = (attempt) => {
        if (attempt > 1) return;
        received.resolve();
        return answered.promise;
      };
      return { received: received.promise, answer: answered.resolve };
    },
    stop: () => server.stop(true),
  };
}

let provider: ReturnType<typeof rotatingProvider>;

const settings = getSettings();

beforeAll(async () => {
  podA = await startPod("a");
  podB = await startPod("b");
  impatientPod = await startPod("impatient", 500);
  await resetTestPgDatabase(podA.database);
  await seedCommonTestPgFixtures(podA.database);
  await new ConnectionStorage(podA.database.db, vault).create({
    id: CONNECTION_ID,
    organization_id: "org_123",
    created_by: "user_1",
    title: "Example",
    connection_type: "HTTP",
    connection_url: "https://mcp.example.com/mcp",
    connection_token: null,
    tools: null,
  });
  const account = await new GitProviderAccountStorage(podA.database.db).upsert({
    organizationId: "org_123",
    type: "gitlab",
    host: "gitlab.example.com",
    authKind: "oauth",
    externalAccountId: "7",
    login: "octo",
    createdBy: "user_1",
  });
  accountId = account.id;
  const channel = await new ChannelsStorage(podA.database.db).createConnection({
    organizationId: "org_123",
    source: "example",
    externalId: "bot",
  });
  channelUse = {
    organizationId: "org_123",
    connectionId: channel!.connection.id,
    purpose: "reader",
  };

  DBOS.setConfig(
    buildDbosConfig({
      systemDatabaseUrl: getSettings().databaseUrl,
      poolSize: 4,
      executorID: undefined,
    }),
  );
  await DBOS.launch();
  await DBOS.registerQueue(OAUTH_REFRESH_QUEUE, { minPollingIntervalMs: 100 });
});

afterAll(async () => {
  setGlobalSettings(settings);
  await DBOS.shutdown();
  await closeDatabase(getDb());
  for (const pod of [podA, podB, impatientPod]) {
    await closeTestPgDatabase(pod.database);
  }
}, 60_000);

beforeEach(() => {
  provider = rotatingProvider();
  for (const pod of [podA, podB, impatientPod]) {
    pod.refresh.clearRefreshBackoff();
  }
});

afterEach(async () => {
  await provider.stop();
});

const stores = [
  {
    name: "MCP connection grants",
    ownerId: () => CONNECTION_ID,
    secretColumns: ["accessToken", "refreshToken", "clientSecret"],
    storeOf: (pod: Pod): Store =>
      new DownstreamTokenStorage(pod.database.db, vault),
  },
  {
    name: "git account grants",
    ownerId: () => accountId,
    secretColumns: ["access_token", "refresh_token", "client_secret"],
    storeOf: (pod: Pod): Store =>
      new GitProviderAccountCredentialStorage(pod.database.db, vault),
  },
  {
    name: "shared credentials",
    ownerId: () => credentialId,
    secretColumns: ["secret", "refresh_token", "client_secret"],
    storeOf: (pod: Pod): Store =>
      new ChannelGrantStorage(pod.database.db, vault),
  },
];

for (const { name, ownerId, secretColumns, storeOf } of stores) {
  describe(`refresh across pods: ${name}`, () => {
    beforeAll(() => {
      // The provider is a local server: allowed as it is only for git accounts.
      const { table } = storeOf(podA);
      setGlobalSettings({
        ...settings,
        mcpAllowPrivateUrls: table !== "git_provider_account_credentials",
      });
    });

    const grant = (
      overrides: Partial<DownstreamTokenData> = {},
    ): DownstreamTokenData => ({
      connectionId: ownerId(),
      accessToken: "access-0",
      refreshToken: "refresh-0",
      scope: null,
      expiresAt: new Date(Date.now() - 1000),
      clientId: "client",
      clientSecret: "client-secret",
      tokenEndpoint: provider.tokenEndpoint,
      ...overrides,
    });
    const reconnected = () =>
      grant({
        accessToken: "access-reconnected",
        refreshToken: "refresh-reconnected",
        expiresAt: new Date(Date.now() + 3600_000),
      });
    const validToken = (pod: Pod, force = false) =>
      pod.refresh.getValidDownstreamAccessToken({
        connectionId: ownerId(),
        tokenStorage: storeOf(pod),
        force,
      });

    beforeEach(async () => {
      await storeOf(podA).upsert(grant());
    });

    it("sends the refresh token once and gives both pods the new token", async () => {
      provider.onRequest(() => Bun.sleep(300));

      const [a, b] = await Promise.all([validToken(podA), validToken(podB)]);

      expect(provider.requests).toEqual(["refresh-0"]);
      expect(a.accessToken).toBe("access-1");
      expect(b.accessToken).toBe("access-1");
      expect((await storeOf(podA).get(ownerId()))?.refreshToken).toBe(
        "refresh-1",
      );
    });

    it("forces one refresh when both pods saw the token rejected", async () => {
      await storeOf(podA).upsert(grant({ expiresAt: null }));
      provider.onRequest(() => Bun.sleep(300));

      const [a, b] = await Promise.all([
        validToken(podA, true),
        validToken(podB, true),
      ]);

      expect(provider.requests).toEqual(["refresh-0"]);
      expect(a.accessToken).toBe("access-1");
      expect(b.accessToken).toBe("access-1");
    });

    it("uses the stored grant when another pod refreshed after this one read it", async () => {
      const stale = await storeOf(podB).get(ownerId());
      await validToken(podA);

      expect(await podB.refresh.refreshAndStore(stale!, storeOf(podB))).toBe(
        "access-1",
      );

      expect(provider.requests).toEqual(["refresh-0"]);
      expect((await storeOf(podA).get(ownerId()))?.accessToken).toBe(
        "access-1",
      );
    });

    it("keeps a reconnected grant when the old one gets invalid_grant", async () => {
      provider.accept("another-token");
      provider.onRequest(async () => {
        await storeOf(podB).upsert(reconnected());
      });

      expect((await validToken(podA)).accessToken).toBe("access-reconnected");

      expect((await storeOf(podA).get(ownerId()))?.refreshToken).toBe(
        "refresh-reconnected",
      );
    });

    it("does not overwrite a reconnected grant with an older refresh", async () => {
      provider.onRequest(async () => {
        await storeOf(podB).upsert(reconnected());
      });

      expect((await validToken(podA)).accessToken).toBe("access-reconnected");

      expect((await storeOf(podA).get(ownerId()))?.refreshToken).toBe(
        "refresh-reconnected",
      );
    });

    it("does not bring back a grant that was deleted during the refresh", async () => {
      provider.onRequest(() => storeOf(podB).delete(ownerId()));

      expect((await validToken(podA)).accessToken).toBeNull();

      expect(await storeOf(podA).get(ownerId())).toBeNull();
    });

    it("refreshes a reconnected grant while the old one's refresh is running", async () => {
      const first = provider.holdFirstRequest();
      const old = validToken(podA);
      await first.received;
      await storeOf(podB).upsert(reconnected());
      provider.accept("refresh-reconnected");

      expect((await validToken(podA, true)).accessToken).toBe("access-2");

      first.answer();
      expect((await old).accessToken).toBe("access-2");
      expect((await storeOf(podA).get(ownerId()))?.refreshToken).toBe(
        "refresh-2",
      );
    });

    it("starts over when the pod that was refreshing died", async () => {
      const first = provider.holdFirstRequest();
      const old = validToken(podA);
      await first.received;
      // As if the dead pod's request had not reached the provider.
      provider.accept("refresh-0");
      await sql`
        UPDATE dbos.workflow_status
        SET started_at_epoch_ms = started_at_epoch_ms - 61000
        WHERE queue_name = ${OAUTH_REFRESH_QUEUE} AND status = 'PENDING'
      `.execute(podB.database.db);

      expect((await validToken(podB)).accessToken).toBe("access-2");

      expect((await old).accessToken).toBe("access-2");
      expect(provider.requests).toEqual(["refresh-0", "refresh-0"]);
      first.answer();
    });

    it("stops waiting for a refresh that does not end", async () => {
      const first = provider.holdFirstRequest();
      const patient = validToken(podA);
      await first.received;

      expect((await validToken(impatientPod)).state).toBe("refresh_failed");

      first.answer();
      expect((await patient).accessToken).toBe("access-1");
      expect(provider.requests).toEqual(["refresh-0"]);
    });

    it("refreshes for a caller inside a DBOS step", async () => {
      inStep = async () => (await validToken(podA)).state;

      const run = await DBOS.startWorkflow(callInStep)();

      expect(await run.getResult()).toBe("refreshed");
      expect(provider.requests).toEqual(["refresh-0"]);
    });

    it("stores no secret, plain or encrypted, in the workflow", async () => {
      const secrets = async () => {
        const grant = await storeOf(podA).get(ownerId());
        const columns = sql.join(secretColumns.map((c) => sql.ref(c)));
        const { rows } = await sql<Record<string, string>>`
          SELECT ${columns} FROM ${sql.table(storeOf(podA).table)}
        `.execute(podA.database.db);
        return [
          grant!.accessToken,
          grant!.refreshToken!,
          grant!.clientSecret!,
          ...rows.flatMap((row) => Object.values(row)),
        ];
      };
      const before = await secrets();
      await validToken(podA);
      const after = await secrets();

      const { rows } = await sql`
        SELECT to_jsonb(w) AS workflow, to_jsonb(s) AS step
        FROM dbos.workflow_status w
        JOIN dbos.operation_outputs s USING (workflow_uuid)
        WHERE w.name = 'tokenRefreshWorkflow'
      `.execute(podA.database.db);
      const stored = JSON.stringify(rows);
      expect(stored).toContain(ownerId());
      expect(stored).toContain("refreshed");
      for (const secret of [...before, ...after]) {
        expect(stored).not.toContain(secret);
      }
    });

    it("still deletes an unchanged grant the provider rejects", async () => {
      provider.accept("another-token");

      expect((await validToken(podA)).state).toBe("refresh_failed");

      expect(await storeOf(podA).get(ownerId())).toBeNull();
    });
  });
}
