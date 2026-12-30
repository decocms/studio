/**
 * The decofile GET streams the merged document instead of building it in the
 * heap, from the disk cache when it's on and from memory when it's off, and
 * refuses a site over FAST_PREVIEW_DECOFILE_MAX_BYTES with 413
 * `decofile-too-large`.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRAFT_TOKEN_HEADER } from "@decocms/shared/decofile";
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import { resetDecofileDiskCacheForTests } from "@/decofile/disk-cache";
import { signDraftToken } from "@/decofile/draft-token";
import { mergedDocSha } from "@/decofile/read-decofile";
import {
  type RepoContentClient,
  RepoWriteConflict,
  type TreeEntry,
} from "@/git-providers";
import type { DecofilePendingBlock } from "@/storage/types";
import type { Env } from "../hono-env";
import { createDecofileRoutes } from "./decofile";

const ORG = "org";
const BLOCK = `{"__resolveType":"page","title":"${"x".repeat(80)}"}`;
/** `org_sites`: slug -> owner (the token's org is ORG, its project p1). */
const SITES: Record<
  string,
  { organizationId: string | null; projectId: string | null }
> = {
  acme: { organizationId: ORG, projectId: "p1" },
  "acme-legacy": { organizationId: ORG, projectId: null },
  "acme-other": { organizationId: ORG, projectId: "p2" },
  victim: { organizationId: "other-org", projectId: null },
  tombstone: { organizationId: null, projectId: null },
};
const cacheDir = mkdtempSync(join(tmpdir(), "decofile-read-test-"));

function useCache(on: boolean) {
  process.env.FAST_PREVIEW_CACHE_DIR = on ? cacheDir : "";
  resetDecofileDiskCacheForTests();
}

beforeEach(() => {
  // Room for two BLOCKs, not three.
  process.env.FAST_PREVIEW_DECOFILE_MAX_BYTES = String(BLOCK.length * 2);
});

// `app.request()` has no server to drain or cancel a body, so a 200 a test
// leaves unread keeps the cached document's FileHandle open until GC closes it,
// which Bun reports as an uncaught error in whichever test runs then. Collect
// now so that error lands next to the test that leaked: read every body.
afterEach(() => {
  Bun.gc(true);
});

afterAll(() => {
  delete process.env.FAST_PREVIEW_DECOFILE_MAX_BYTES;
  useCache(false);
  rmSync(cacheDir, { recursive: true, force: true });
});

let repoSeq = 0;

/** A repo holding `blocks` (file stem -> content); `sized` controls whether
 * the tree reports blob sizes (GitHub does, GitLab doesn't). */
function setup(
  blocks: Record<string, string>,
  sized = true,
  archive: () => ReadableStream<Uint8Array> | null = () => null,
  options: {
    hasCms?: Promise<boolean>;
    draftExists?: boolean;
    create?: () => Promise<void>;
    /** The project's directory in the repository. */
    path?: string;
  } = {},
) {
  const calls = {
    tree: 0,
    blobs: [] as string[],
    projects: 0,
    created: [] as { branch: string; sha: string }[],
  };
  /** Saves held until publish, laid over the head on every read. */
  const pending: DecofilePendingBlock[] = [];
  const tree: TreeEntry[] = Object.entries(blocks).map(([stem, content]) => ({
    path: `.deco/blocks/${stem}.json`,
    type: "blob",
    sha: Bun.hash(content).toString(16).padStart(40, "0"),
    ...(sized ? { size: content.length } : {}),
  }));
  const bySha = new Map(tree.map((e, i) => [e.sha, Object.values(blocks)[i]!]));
  const client = {
    // Unique per test: reads single-flight and cache on (repo, sha).
    repo: {
      provider: "github",
      host: "github.com",
      path: `acme/r${++repoSeq}`,
    },
    getDefaultBranch: async () => "production",
    getBranch: async (branch: string) =>
      branch === "draft" && options.draftExists === false
        ? null
        : { sha: "a".repeat(40) },
    createBranch: async (branch: string, sha: string) => {
      calls.created.push({ branch, sha });
      await options.create?.();
    },
    getArchive: async () => archive(),
    listDecofileEntries: async () => {
      calls.tree++;
      return tree;
    },
    readBlob: async (sha: string) => {
      calls.blobs.push(sha);
      return bySha.get(sha)!;
    },
  } as unknown as RepoContentClient;

  /** `projects`: the caller's custom role is scoped to those projects. */
  function app(user: boolean, projects?: string[]) {
    const role = projects ? "editor" : "owner";
    const ctx = {
      organization: { id: ORG, slug: ORG },
      auth: user
        ? {
            user: { id: "user", role },
            ...(projects
              ? { permissions: { projects }, permissionsOrganizationId: ORG }
              : {}),
          }
        : {},
      access: { getRole: () => role, check: async () => {} },
      storage: {
        decofilePendingBlocks: { list: async () => pending },
        organizationSettings: { get: async () => ({ flags: {} }) },
        orgSites: { getBySlug: async (slug: string) => SITES[slug] ?? null },
        virtualMcps: {
          findById: async (id: string) => {
            calls.projects++;
            return {
              id,
              organization_id: ORG,
              metadata: {
                previewServerUrl: "https://www.acme.test",
                repository: { owner: "acme", name: "site" },
                runtime: { path: options.path },
              },
              connections: [],
            };
          },
        },
      },
    } as unknown as StudioContext;
    const hono = new Hono<Env>();
    hono.use("*", async (c, next) => {
      c.set("studioContext", ctx);
      await next();
    });
    hono.route(
      "/decofile",
      createDecofileRoutes({
        repoClientFor: async () => client,
        hasCms: async () => options.hasCms ?? true,
      }),
    );
    return hono;
  }

  return {
    calls,
    pending,
    read: (headers?: Record<string, string>) =>
      app(true).request("/decofile/p1/draft", { headers }),
    readScoped: (projects: string[], project: string) =>
      app(true, projects).request(`/decofile/${project}/draft`),
    readQuery: (query: string) =>
      app(false).request(`/decofile/p1/draft?${query}`),
    readAnonymous: (token: string, site?: string) =>
      app(false).request(
        `/decofile/p1/draft?token=${encodeURIComponent(token)}${
          site === undefined ? "" : `&site=${encodeURIComponent(site)}`
        }`,
      ),
  };
}

for (const cache of [true, false]) {
  describe(`decofile GET (disk cache ${cache ? "on" : "off"})`, () => {
    beforeEach(() => useCache(cache));

    it("refuses an oversized tree before fetching any block", async () => {
      const { read, calls } = setup({ a: BLOCK, b: BLOCK, c: BLOCK });
      const res = await read();
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ code: "decofile-too-large" });
      expect(calls.blobs).toEqual([]);
    });

    it("refuses oversized content when the tree carries no sizes", async () => {
      const { read } = setup({ a: BLOCK, b: BLOCK, c: BLOCK }, false);
      const res = await read();
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ code: "decofile-too-large" });
    });

    it("streams the editor wrapper around the merged document", async () => {
      const { read } = setup({ "pages-1": BLOCK, "pages-0": BLOCK });
      const res = await read();
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        version: string;
        token: string;
        decofile: Record<string, unknown>;
      };
      expect(body.version).toBe("a".repeat(40));
      expect(body.token).toBeString();
      expect(Object.keys(body.decofile)).toEqual(["pages-0", "pages-1"]);
      expect(body.decofile["pages-0"]).toEqual(JSON.parse(BLOCK));
    });

    it("appends planning posts to the anonymous preview pull", async () => {
      process.env.FAST_PREVIEW_DECOFILE_MAX_BYTES = "";
      const { read, readAnonymous } = setup({
        "blog-manager%2Fposts%2Fabc": JSON.stringify({
          post: { slug: "guia", status: "draft" },
        }),
        home: BLOCK,
      });
      const { token } = (await (await read()).json()) as { token: string };
      const res = await readAnonymous(token);
      expect(res.status).toBe(200);
      const doc = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(doc)).toEqual([
        "blog-manager/posts/abc",
        "home",
        "collections/blog/posts/abc",
      ]);
      expect(doc["collections/blog/posts/abc"]).toMatchObject({
        post: { slug: "guia", status: "published" },
      });
    });

    it("answers an unchanged draft without opening its document", async () => {
      const { read, readAnonymous, calls } = setup({ home: BLOCK });
      const first = await read();
      expect(first.headers.get("cache-control")).toBe("private, no-cache");
      await first.json();
      const opened = { ...calls, blobs: [...calls.blobs] };

      // As the browser sends it back: weakened by the edge that compressed it.
      const kept = { "if-none-match": `W/${first.headers.get("etag")}` };
      const again = await read(kept);
      expect(again.status).toBe(304);
      expect(calls.tree).toBe(opened.tree);
      expect(calls.blobs).toEqual(opened.blobs);

      const token = again.headers.get(DRAFT_TOKEN_HEADER)!;
      const pulled = await readAnonymous(token);
      expect(pulled.status).toBe(200);
      expect(pulled.headers.get("cache-control")).toBe("no-store");
      expect(pulled.headers.get(DRAFT_TOKEN_HEADER)).toBeNull();
      expect(await pulled.json()).toEqual({ home: JSON.parse(BLOCK) });
    });

    it("sends the document again once a save changed it", async () => {
      const { read, pending } = setup({ home: BLOCK });
      const first = await read();
      await first.json();
      pending.push({
        blockKey: "home",
        content: { title: "Changed" },
        revision: "1",
      });
      const again = await read({
        "if-none-match": first.headers.get("etag")!,
      });
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({
        decofile: { home: { title: "Changed" } },
      });
    });

    it("sends the document again once the project's path changed", async () => {
      const atRoot = await setup({ home: BLOCK }).read();
      await atRoot.json();
      const moved = setup({ home: BLOCK }, true, undefined, { path: "site" });
      const again = await moved.read({
        "if-none-match": atRoot.headers.get("etag")!,
      });
      expect(again.status).toBe(200);
      const { decofile } = (await again.json()) as { decofile: unknown };
      expect(decofile).toEqual({});
    });

    it("tells an open editor that asks with its version if the draft moved", async () => {
      const { read, pending } = setup({ home: BLOCK });
      const asked = { "if-none-match": `"${"a".repeat(40)}"` };
      expect((await read(asked)).status).toBe(304);
      pending.push({ blockKey: "home", content: null, revision: "1" });
      const moved = await read(asked);
      expect(moved.status).toBe(200);
      await moved.json();
    });

    it("serves an empty site", async () => {
      const { read, readAnonymous } = setup({});
      const { token, decofile } = (await (await read()).json()) as {
        token: string;
        decofile: unknown;
      };
      expect(decofile).toEqual({});
      expect(await (await readAnonymous(token)).json()).toEqual({});
    });
  });
}

describe("decofile GET of a branch that does not exist yet", () => {
  beforeEach(() => useCache(false));

  it("streams the commit it forks from while creating it, and ends once it exists", async () => {
    const creation = Promise.withResolvers<void>();
    const { read, calls } = setup({ home: BLOCK }, true, undefined, {
      draftExists: false,
      create: () => creation.promise,
    });
    const res = await read();
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const readChunk = async () => {
      const { done, value } = await reader.read();
      if (done) throw new Error("the body ended");
      text += decoder.decode(value);
    };
    while (!text.endsWith(`${BLOCK}}`)) await readChunk();

    let ended = false;
    const end = readChunk().then(() => {
      ended = true;
    });
    await Bun.sleep(20);
    expect(ended).toBe(false);

    creation.resolve();
    await end;
    expect(JSON.parse(text)).toMatchObject({
      version: "a".repeat(40),
      decofile: { home: JSON.parse(BLOCK) },
    });
    expect(calls.created).toEqual([{ branch: "draft", sha: "a".repeat(40) }]);
  });

  it("opens the content and logs why when the branch can't be created", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { read } = setup({ home: BLOCK }, true, undefined, {
      draftExists: false,
      create: async () => {
        throw new RepoWriteConflict("draft already exists", {
          cause: new Error("refused by a repository rule"),
        });
      },
    });
    expect(await (await read()).json()).toMatchObject({
      decofile: { home: JSON.parse(BLOCK) },
    });
    const logged = [...warn.mock.calls];
    warn.mockRestore();
    expect(logged).toEqual([
      [
        "decofile: could not create the draft branch",
        { error: "refused by a repository rule" },
      ],
    ]);
  });

  it("answers a document the browser kept only once the branch exists", async () => {
    const creation = Promise.withResolvers<void>();
    const { read } = setup({ home: BLOCK }, true, undefined, {
      draftExists: false,
      create: () => creation.promise,
    });
    let answered = false;
    const again = (async () => {
      const tag = mergedDocSha("a".repeat(40), null, "doc");
      const res = await read({ "if-none-match": `W/"${tag}"` });
      answered = true;
      return res;
    })();
    await Bun.sleep(20);
    expect(answered).toBe(false);

    creation.resolve();
    expect((await again).status).toBe(304);
  });

  it("keeps an anonymous draft pull on the published site", async () => {
    const { readAnonymous, calls } = setup({ home: BLOCK }, true, undefined, {
      draftExists: false,
    });
    const token = signDraftToken({
      organizationId: ORG,
      virtualMcpId: "p1",
      branch: "draft",
    });
    expect((await readAnonymous(token)).status).toBe(404);
    expect(calls.created).toEqual([]);
  });
});

describe("decofile GET and the plan", () => {
  beforeEach(() => useCache(false));

  it("reads while the plan is checked, and answers nothing of it when the plan says no", async () => {
    const plan = Promise.withResolvers<boolean>();
    const { read, calls } = setup({ home: BLOCK }, true, undefined, {
      hasCms: plan.promise,
      draftExists: false,
    });
    const pending = read();
    while (calls.blobs.length === 0) await Bun.sleep(1);
    plan.resolve(false);
    const res = await pending;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "This organization's plan does not include the CMS",
      code: "feature_not_in_plan",
    });
    expect(res.headers.get("etag")).toBeNull();
    expect(calls.created).toEqual([]);
  });

  it("resolves the project once per read", async () => {
    const { read, calls } = setup({ home: BLOCK });
    expect((await read()).status).toBe(200);
    expect(calls.projects).toBe(1);
  });
});

describe("decofile GET for a role scoped to some projects", () => {
  beforeEach(() => useCache(false));

  it("reads the role's projects and refuses the org's others", async () => {
    const { readScoped } = setup({ home: BLOCK });
    expect((await readScoped(["p1"], "p1")).status).toBe(200);
    const res = await readScoped(["p1"], "p2");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe(
      "project_not_allowed",
    );
    expect((await readScoped([], "p1")).status).toBe(403);
  });
});

describe("decofile GET for a named site", () => {
  beforeEach(() => useCache(false));

  it("confirms a site the token's org owns, whatever its project; refuses any other", async () => {
    const { read, readAnonymous, readQuery } = setup({ home: BLOCK });
    const { token } = (await (await read()).json()) as { token: string };
    // the org is the boundary: a site linked to another of its projects passes
    for (const site of ["acme", "acme-legacy", "acme-other"]) {
      const res = await readAnonymous(token, site);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-deco-draft-site")).toBe(site);
    }
    for (const site of ["victim", "tombstone", "unknown", ""]) {
      const res = await readAnonymous(token, site);
      expect(res.status).toBe(403);
      expect(res.headers.get("x-deco-draft-site")).toBeNull();
    }
    // a repeated `site`: the value checked is the value confirmed, so a
    // runtime comparing the header with its own name can't be misled
    const t = encodeURIComponent(token);
    const owned = await readQuery(`token=${t}&site=acme&site=victim`);
    expect(owned.status).toBe(200);
    expect(owned.headers.get("x-deco-draft-site")).toBe("acme");
    expect((await readQuery(`token=${t}&site=victim&site=acme`)).status).toBe(
      403,
    );
    // a runtime that names no site gets no confirmation
    const res = await readAnonymous(token);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-deco-draft-site")).toBeNull();
  });
});

describe("decofile GET cache reuse", () => {
  beforeEach(() => useCache(true));

  it("serves a repeat read from the cached document without merging", async () => {
    const { read, calls } = setup({ a: BLOCK });
    const first = await (await read()).text();
    const second = await (await read()).text();
    expect(calls.tree).toBe(1);
    expect(JSON.parse(second).decofile).toEqual(JSON.parse(first).decofile);
  });
});

describe("decofile GET cold read", () => {
  beforeEach(() => useCache(true));

  it("merges a cold site from its tarball without blob fetches", async () => {
    process.env.FAST_PREVIEW_DECOFILE_MAX_BYTES = "";
    const blocks = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [
        `pages-${String(i).padStart(2, "0")}`,
        `{"n":${i}}`,
      ]),
    );
    const src = mkdtempSync(join(tmpdir(), "decofile-tar-"));
    const blocksDir = join(src, "repo-sha", ".deco", "blocks");
    mkdirSync(blocksDir, { recursive: true });
    for (const [stem, content] of Object.entries(blocks)) {
      writeFileSync(join(blocksDir, `${stem}.json`), content);
    }
    const tgz = join(src, "repo.tgz");
    Bun.spawnSync(["tar", "-czf", tgz, "-C", src, "repo-sha"]);
    try {
      const { read, calls } = setup(blocks, true, () => Bun.file(tgz).stream());
      const res = await read();
      expect(res.status).toBe(200);
      const { decofile } = (await res.json()) as {
        decofile: Record<string, unknown>;
      };
      expect(Object.keys(decofile)).toEqual(Object.keys(blocks));
      expect(decofile["pages-59"]).toEqual({ n: 59 });
      expect(calls.blobs).toEqual([]);
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });
});

describe("decofile GET with held saves", () => {
  beforeEach(() => useCache(true));

  it("lays the held saves over the head, cached per version", async () => {
    process.env.FAST_PREVIEW_DECOFILE_MAX_BYTES = "";
    const { read, calls, pending } = setup({
      gone: '{"v":1}',
      home: '{"v":1}',
      tail: '{"v":1}',
    });
    const head = (await (await read()).json()) as {
      version: string;
      decofile: Record<string, unknown>;
    };
    expect(head.decofile).toEqual({
      gone: { v: 1 },
      home: { v: 1 },
      tail: { v: 1 },
    });

    pending.push(
      { blockKey: "home", content: { v: 2 }, revision: "1" },
      { blockKey: "gone", content: null, revision: "1" },
      { blockKey: "new", content: { v: 1 }, revision: "1" },
    );
    const held = (await (await read()).json()) as {
      version: string;
      decofile: Record<string, unknown>;
    };
    expect(held.version).not.toBe(head.version);
    // Replaced in place, deleted, and the new block last.
    expect(Object.entries(held.decofile)).toEqual([
      ["home", { v: 2 }],
      ["tail", { v: 1 }],
      ["new", { v: 1 }],
    ]);

    // Same held saves: the overlaid document comes from the cache.
    const treeReads = calls.tree;
    const again = (await (await read()).json()) as { decofile: unknown };
    expect(again.decofile).toEqual(held.decofile);
    expect(calls.tree).toBe(treeReads);
  });
});
