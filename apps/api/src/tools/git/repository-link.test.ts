import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import type { RepoRef } from "@decocms/shared/git-providers";
import { getSettings, type Settings, setGlobalSettings } from "@/settings";
import type { RepositoryRecord } from "@/storage/repositories";
import { REPOSITORY_LINK } from "./index";

/** A bot's connect-repo link waits for the repository to be linked. */
describe("REPOSITORY_LINK tells the WhatsApp worker", () => {
  const original = getSettings();
  let received: unknown[] = [];
  const worker = Bun.serve({
    port: 0,
    fetch: async (req) => {
      received.push(await req.json());
      return new Response(null, { status: 202 });
    },
  });
  afterEach(() => {
    setGlobalSettings(original);
    received = [];
  });
  afterAll(() => worker.stop(true));

  const ctx = () =>
    ({
      auth: { user: { id: "user_1" } },
      organization: { id: "org_1" },
      access: { check: mock(async () => {}) },
      storage: {
        repositories: {
          upsert: mock(
            async (p: { organizationId: string; ref: RepoRef }) =>
              ({
                id: "repo_1",
                organizationId: p.organizationId,
                accountId: null,
                provider: p.ref.provider,
                host: p.ref.host,
                path: p.ref.path,
                externalId: null,
                defaultBranch: null,
                webUrl: `https://${p.ref.host}/${p.ref.path}`,
                visibility: "public",
                legacyConnectionId: null,
              }) as unknown as RepositoryRecord,
          ),
        },
      },
    }) as unknown as Parameters<typeof REPOSITORY_LINK.handler>[1];
  const configure = () =>
    setGlobalSettings({
      ...original,
      channelsWorkers: {
        whatsapp: { url: worker.url.origin, token: "wa-token" },
      } satisfies Settings["channelsWorkers"],
    });
  const settled = async () => {
    for (let i = 0; i < 50 && received.length === 0; i++) await Bun.sleep(10);
  };

  test("a linked repository, by its id and host/path, as the org's repository", async () => {
    configure();
    const out = await REPOSITORY_LINK.handler(
      { url: "https://github.com/octo/site" },
      ctx(),
    );
    expect(out.repository.id).toBe("repo_1");
    await settled();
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

  test("nothing when no repository was linked", async () => {
    configure();
    await expect(
      REPOSITORY_LINK.handler({ url: "not a repository" }, ctx()),
    ).rejects.toThrow();
    await Bun.sleep(100);
    expect(received).toEqual([]);
  });
});
