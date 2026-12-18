/**
 * A bot's connect-repo link waits for the repository to be linked:
 * `REPOSITORY_LINK` through the real context, auth and Postgres, telling a
 * WhatsApp worker that is a real HTTP server. Only the git provider's API is
 * answered here.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { metrics, trace } from "@opentelemetry/api";
import { auth } from "@/auth";
import { issueStudioToken } from "@/auth/jwt";
import { createStudioContextFactory } from "@/core/context-factory";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { CredentialVault } from "@/encryption/credential-vault";
import { getSettings, type Settings, setGlobalSettings } from "@/settings";
import { REPOSITORY_LINK } from "./index";

const ORG = "org_1";
const USER = "user_1";

describe("REPOSITORY_LINK tells the WhatsApp worker", () => {
  const original = getSettings();
  const originalFetch = globalThis.fetch;
  let database: StudioDatabase;
  let createContext: Awaited<ReturnType<typeof createStudioContextFactory>>;
  let received: Record<string, unknown>[] = [];
  let status = 202;
  const worker = Bun.serve({
    port: 0,
    fetch: async (req) => {
      received.push((await req.json()) as Record<string, unknown>);
      return new Response(null, { status });
    },
  });

  beforeAll(async () => {
    database = await connectTestPgDatabase();
    // Nothing here reads monitoring; the default engines load DuckDB, whose
    // finalizer crashes Bun on exit.
    const engine = { query: async () => [] };
    createContext = await createStudioContextFactory({
      db: database.db,
      auth,
      encryption: { key: CredentialVault.generateKey() },
      observability: {
        tracer: trace.getTracer("test"),
        meter: metrics.getMeter("test"),
      },
      monitoringEngines: { monitoringEngine: engine, metricEngine: engine },
    });
  });

  /** The org and its owner, who makes every link. */
  const seedOrg = async () => {
    await seedCommonTestPgFixtures(database);
    await database.db
      .insertInto("member")
      .values({
        id: "member_1",
        organizationId: ORG,
        userId: USER,
        role: "owner",
        createdAt: new Date().toISOString(),
      })
      .execute();
  };

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedOrg();
    configure("whatsapp");
  });

  afterEach(() => {
    setGlobalSettings(original);
    globalThis.fetch = originalFetch;
    received = [];
    status = 202;
  });

  afterAll(async () => {
    worker.stop(true);
    await closeTestPgDatabase(database);
  });

  const configure = (source: "whatsapp" | "discord") =>
    setGlobalSettings({
      ...original,
      channelsWorkers: {
        [source]: { url: worker.url.origin, token: "worker-token" },
      } satisfies Settings["channelsWorkers"],
    });

  /** The org owner's own request. */
  const context = async () =>
    createContext(
      new Request("http://studio.test/mcp", {
        headers: {
          authorization: `Bearer ${await issueStudioToken({
            sub: USER,
            metadata: {
              studioUrl: "http://studio.test",
              connectionId: "conn_test",
              organizationId: ORG,
            },
            permissions: {},
          })}`,
        },
      }),
    );
  const link = async (url: string, accountId?: string) =>
    (await REPOSITORY_LINK.execute({ url, accountId }, await context()))
      .repository;

  /** A GitLab account connected with a token, as GIT_ACCOUNT_CONNECT_TOKEN stores it. */
  const connectGitlab = async () => {
    const { storage } = await context();
    const account = await storage.gitProviderAccounts.upsert({
      organizationId: ORG,
      type: "gitlab",
      host: "gitlab.com",
      authKind: "token",
      externalAccountId: "7",
      login: "octo",
      createdBy: USER,
    });
    await storage.gitProviderAccountCredentials.upsert({
      connectionId: account.id,
      accessToken: "gitlab-token",
      refreshToken: null,
      scope: null,
      expiresAt: null,
      clientId: null,
      clientSecret: null,
      tokenEndpoint: null,
    });
    return account.id;
  };
  /** Answers GitLab's API; every other request goes out for real. */
  const gitlabAnswers = (answer: () => Response) => {
    const asked: string[] = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://gitlab.com/"))
        return originalFetch(input, init);
      asked.push(`${new Headers(init?.headers).get("authorization")} ${url}`);
      return answer();
    }) as typeof fetch;
    return asked;
  };

  const stored = () =>
    database.db
      .selectFrom("repositories")
      .select(["id", "organization_id", "account_id", "host", "path"])
      .execute();
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10);
    expect(done()).toBe(true);
  };
  const notice = (id: string | undefined, name: string) => ({
    org_id: ORG,
    connection_id: id,
    token_at: expect.any(String),
    app: "repository",
    name,
  });
  /**
   * Nothing was sent before this: a link made now is the first one the worker
   * hears about.
   */
  const expectNothingSent = async () => {
    configure("whatsapp");
    const next = await link("https://github.com/octo/next");
    await until(() => received.length > 0);
    expect(received).toEqual([notice(next.id, "github.com/octo/next")]);
  };

  test("a public repository, by its stored id and host/path", async () => {
    const repository = await link("https://www.GitHub.com/octo/site.git");
    const rows = await stored();
    expect(rows).toEqual([
      {
        id: repository.id,
        organization_id: ORG,
        account_id: null,
        host: "github.com",
        path: "octo/site",
      },
    ]);
    await until(() => received.length > 0);
    expect(received).toEqual([notice(rows[0]?.id, "github.com/octo/site")]);
  });

  test("a repository linked again, by the id it already had", async () => {
    await link("https://github.com/octo/site");
    const [first] = await stored();
    await until(() => received.length === 1);

    await link("git@github.com:Octo/Site.git");
    expect(await stored()).toEqual([{ ...first!, path: "Octo/Site" }]);
    await until(() => received.length === 2);
    expect(received).toEqual([
      notice(first?.id, "github.com/octo/site"),
      notice(first?.id, "github.com/Octo/Site"),
    ]);
  });

  test("a repository linked through an account, as the provider names it", async () => {
    const accountId = await connectGitlab();
    const asked = gitlabAnswers(() =>
      Response.json({
        id: 42,
        path_with_namespace: "Octo/team/site",
        default_branch: "main",
        visibility: "private",
      }),
    );
    const repository = await link("octo/team/site", accountId);
    expect(asked).toEqual([
      "Bearer gitlab-token https://gitlab.com/api/v4/projects/octo%2Fteam%2Fsite",
    ]);
    const rows = await stored();
    expect(rows).toEqual([
      {
        id: repository.id,
        organization_id: ORG,
        account_id: accountId,
        host: "gitlab.com",
        path: "Octo/team/site",
      },
    ]);
    await until(() => received.length > 0);
    expect(received).toEqual([
      notice(rows[0]?.id, "gitlab.com/Octo/team/site"),
    ]);
  });

  test("nothing when the URL isn't a repository's", async () => {
    await expect(link("not a repository")).rejects.toThrow(
      "Could not recognise the repository URL",
    );
    await expectNothingSent();
  });

  test("nothing when the account can't reach the repository", async () => {
    const accountId = await connectGitlab();
    gitlabAnswers(() => new Response(null, { status: 404 }));
    await expect(link("octo/team/site", accountId)).rejects.toThrow(
      "octo/team/site was not found on gitlab.com",
    );
    await expectNothingSent();
  });

  test("nothing when the repository couldn't be saved", async () => {
    const ctx = await context();
    // The org goes away under the request, so the insert breaks its foreign key.
    await database.db
      .deleteFrom("organization")
      .where("id", "=", ORG)
      .execute();
    await expect(
      REPOSITORY_LINK.execute({ url: "https://github.com/octo/site" }, ctx),
    ).rejects.toThrow("violates foreign key constraint");
    await seedOrg();
    await expectNothingSent();
  });

  test("a worker that refuses doesn't fail the link", async () => {
    status = 500;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const repository = await link("https://github.com/octo/site");
      expect((await stored()).map((row) => row.id)).toEqual([repository.id]);
      await until(() => warn.mock.calls.length > 0);
      expect(warn.mock.calls).toEqual([
        ["[channels] connected notice: whatsapp answered 500"],
      ]);
      expect(received).toEqual([notice(repository.id, "github.com/octo/site")]);
    } finally {
      warn.mockRestore();
    }
  });

  test("a Studio without a WhatsApp worker links it and sends nothing", async () => {
    configure("discord");
    const repository = await link("https://github.com/octo/site");
    expect((await stored()).map((row) => row.id)).toEqual([repository.id]);
    await expectNothingSent();
  });
});
