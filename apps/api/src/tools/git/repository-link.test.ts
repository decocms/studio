import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { CredentialVault } from "@/encryption/credential-vault";
import { getSettings, type Settings, setGlobalSettings } from "@/settings";
import type {
  RepositoryRecord,
  UpsertRepositoryParams,
} from "@/storage/repositories";
import { REPOSITORY_LINK } from "./index";

/** A bot's connect-repo link waits for the repository to be linked. */
describe("REPOSITORY_LINK tells the WhatsApp worker", () => {
  const original = getSettings();
  const originalFetch = globalThis.fetch;
  let received: unknown[] = [];
  let status = 202;
  const worker = Bun.serve({
    port: 0,
    fetch: async (req) => {
      received.push(await req.json());
      return new Response(null, { status });
    },
  });
  afterEach(() => {
    setGlobalSettings(original);
    globalThis.fetch = originalFetch;
    received = [];
    status = 202;
  });
  afterAll(() => worker.stop(true));

  const vault = new CredentialVault("repository-link-test");
  /** The account's stored token, the one row this handler reads itself. */
  const credentials = {
    selectFrom: () => credentials,
    selectAll: () => credentials,
    where: () => credentials,
    executeTakeFirst: async () => ({
      account_id: "acc_1",
      access_token: await vault.encrypt("gitlab-token"),
      refresh_token: null,
      scope: null,
      expires_at: null,
      client_id: null,
      client_secret: null,
      token_endpoint: null,
      created_at: new Date(),
      updated_at: new Date(),
    }),
  };
  const upserted = async (p: UpsertRepositoryParams) =>
    ({
      id: "repo_1",
      organizationId: p.organizationId,
      accountId: p.accountId ?? null,
      provider: p.ref.provider,
      host: p.ref.host,
      path: p.ref.path,
      externalId: p.externalId ?? null,
      defaultBranch: p.defaultBranch ?? null,
      webUrl: `https://${p.ref.host}/${p.ref.path}`,
      visibility: p.visibility ?? "public",
      legacyConnectionId: null,
    }) as unknown as RepositoryRecord;
  const ctx = (upsert = upserted) =>
    ({
      auth: { user: { id: "user_1" } },
      organization: { id: "org_1" },
      access: { check: mock(async () => {}) },
      db: credentials,
      vault,
      storage: {
        repositories: { upsert },
        gitProviderAccounts: {
          get: async () => ({
            id: "acc_1",
            organizationId: "org_1",
            type: "gitlab",
            host: "gitlab.com",
            authKind: "token",
            status: "active",
            login: "octo",
          }),
        },
      },
    }) as unknown as Parameters<typeof REPOSITORY_LINK.handler>[1];
  const configure = (source: "whatsapp" | "discord" = "whatsapp") =>
    setGlobalSettings({
      ...original,
      channelsWorkers: {
        [source]: { url: worker.url.origin, token: "worker-token" },
      } satisfies Settings["channelsWorkers"],
    });
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10);
    expect(done()).toBe(true);
  };
  const namesReceived = () =>
    received.map((body) => (body as { name?: string }).name);
  /**
   * Nothing was sent before this: a link made now is the first one the worker
   * hears about.
   */
  const expectNothingSent = async () => {
    configure();
    await REPOSITORY_LINK.handler(
      { url: "https://github.com/octo/next" },
      ctx(),
    );
    await until(() => received.length > 0);
    expect(namesReceived()).toEqual(["github.com/octo/next"]);
  };

  test("a linked repository, by its id and host/path, as the org's repository", async () => {
    configure();
    const out = await REPOSITORY_LINK.handler(
      { url: "https://github.com/octo/site" },
      ctx(),
    );
    expect(out.repository.id).toBe("repo_1");
    await until(() => received.length > 0);
    expect(received).toEqual([
      {
        org_id: "org_1",
        connection_id: "repo_1",
        token_at: expect.any(String),
        app: "repository",
        name: "github.com/octo/site",
      },
    ]);
  });

  test("a repository linked through an account, as the provider names it", async () => {
    configure();
    const asked: string[] = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://gitlab.com/"))
        return originalFetch(input, init);
      asked.push(`${new Headers(init?.headers).get("authorization")} ${url}`);
      return Response.json({
        id: 42,
        path_with_namespace: "Octo/team/site",
        default_branch: "main",
        visibility: "private",
      });
    }) as typeof fetch;
    const out = await REPOSITORY_LINK.handler(
      { url: "octo/team/site", accountId: "acc_1" },
      ctx(),
    );
    expect(asked).toEqual([
      "Bearer gitlab-token https://gitlab.com/api/v4/projects/octo%2Fteam%2Fsite",
    ]);
    expect(out.repository).toMatchObject({
      id: "repo_1",
      accountId: "acc_1",
      externalId: "42",
    });
    await until(() => received.length > 0);
    expect(received).toEqual([
      {
        org_id: "org_1",
        connection_id: "repo_1",
        token_at: expect.any(String),
        app: "repository",
        name: "gitlab.com/Octo/team/site",
      },
    ]);
  });

  test("nothing when the URL isn't a repository's", async () => {
    configure();
    await expect(
      REPOSITORY_LINK.handler({ url: "not a repository" }, ctx()),
    ).rejects.toThrow("Could not recognise the repository URL");
    await expectNothingSent();
  });

  test("nothing when the repository couldn't be saved", async () => {
    configure();
    await expect(
      REPOSITORY_LINK.handler(
        { url: "https://github.com/octo/site" },
        ctx(async () => {
          throw new Error("database unavailable");
        }),
      ),
    ).rejects.toThrow("database unavailable");
    await expectNothingSent();
  });

  test("a worker that refuses doesn't fail the link", async () => {
    configure();
    status = 500;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const out = await REPOSITORY_LINK.handler(
        { url: "https://github.com/octo/site" },
        ctx(),
      );
      expect(out.repository.id).toBe("repo_1");
      await until(() => warn.mock.calls.length > 0);
      expect(warn.mock.calls).toEqual([
        ["[channels] connected notice: whatsapp answered 500"],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test("a Studio without a WhatsApp worker links it and sends nothing", async () => {
    configure("discord");
    const out = await REPOSITORY_LINK.handler(
      { url: "https://github.com/octo/site" },
      ctx(),
    );
    expect(out.repository.id).toBe("repo_1");
    await expectNothingSent();
  });
});
