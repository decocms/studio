import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  type ChangeSources,
  contentOperation,
  GithubContentClient,
  mapGithubPull,
  resolveEntriesAtPaths,
  treeWriteEntries,
} from "./content";
import type { TreeEntry } from "../content";

/** An in-memory repo tree, keyed by directory path ("" for root). */
function fakeOps(dirs: Record<string, TreeEntry[]>) {
  return {
    resolveSubtreeSha: (_root: string, segments: string[]) => {
      const dir = segments.join("/");
      return Promise.resolve(dir in dirs ? `tree:${dir}` : null);
    },
    treeShallow: (treeSha: string) => {
      const dir = treeSha.slice("tree:".length);
      return Promise.resolve(dirs[dir] ?? []);
    },
  };
}

const blob = (path: string, sha: string): TreeEntry => ({
  path,
  type: "blob",
  sha,
});

describe("resolveEntriesAtPaths", () => {
  it("resolves blobs at the root and in nested directories", async () => {
    const ops = fakeOps({
      "": [
        blob("Header.json", "b1"),
        { ...blob("blocks", "t1"), type: "tree" },
      ],
      blocks: [blob("Footer.json", "b2")],
    });

    const result = await resolveEntriesAtPaths(
      "root",
      ["Header.json", "blocks/Footer.json"],
      ops,
    );

    expect(result.get("Header.json")?.sha).toBe("b1");
    expect(result.get("blocks/Footer.json")?.sha).toBe("b2");
  });

  it("omits a path missing at this commit instead of throwing", async () => {
    const ops = fakeOps({ "": [blob("Header.json", "b1")] });

    const result = await resolveEntriesAtPaths(
      "root",
      ["Header.json", "Deleted.json"],
      ops,
    );

    expect(result.has("Header.json")).toBe(true);
    expect(result.has("Deleted.json")).toBe(false);
  });

  it("omits every path under a directory that does not exist", async () => {
    const ops = fakeOps({ "": [] });

    const result = await resolveEntriesAtPaths(
      "root",
      ["missing/dir/File.json"],
      ops,
    );

    expect(result.size).toBe(0);
  });

  it("lists a shared directory once for paths in the same directory", async () => {
    let listings = 0;
    const dirs = { "": [blob("A.json", "a"), blob("B.json", "b")] };
    const ops = {
      resolveSubtreeSha: fakeOps(dirs).resolveSubtreeSha,
      treeShallow: (treeSha: string) => {
        listings++;
        return fakeOps(dirs).treeShallow(treeSha);
      },
    };

    await resolveEntriesAtPaths("root", ["A.json", "B.json"], ops);

    expect(listings).toBe(1);
  });
});

describe("treeWriteEntries", () => {
  /** Nothing exists at any ref unless a test says so. */
  const uploads: ChangeSources = {
    blobSha: (change) => `blob:${change.path}`,
    copySource: () => null,
  };

  it("maps a write to its blob and a deletion to a null sha", () => {
    const entries = treeWriteEntries(
      [
        { path: ".deco/blocks/Hero.json", content: "{}\n" },
        { path: ".deco/blocks/Old.json", deleted: true },
      ],
      uploads,
    );

    expect(entries).toEqual([
      {
        path: ".deco/blocks/Hero.json",
        mode: "100644",
        type: "blob",
        sha: "blob:.deco/blocks/Hero.json",
      },
      {
        path: ".deco/blocks/Old.json",
        mode: "100644",
        type: "blob",
        sha: null,
      },
    ]);
  });

  it("sends a write's text inline when no blob was uploaded for it (hosted Publish)", () => {
    const entries = treeWriteEntries(
      [
        { path: ".deco/blocks/Hero.json", content: "{}\n" },
        { path: ".deco/blocks/Old.json", deleted: true },
      ],
      { ...uploads, blobSha: () => null },
    );

    expect(entries).toEqual([
      {
        path: ".deco/blocks/Hero.json",
        mode: "100644",
        type: "blob",
        content: "{}\n",
      },
      {
        path: ".deco/blocks/Old.json",
        mode: "100644",
        type: "blob",
        sha: null,
      },
    ]);
  });

  it("keeps the caller's order, since the last entry for a path wins", () => {
    const entries = treeWriteEntries(
      [
        { path: "A.json", deleted: true },
        { path: "A.json", content: "{}\n" },
      ],
      { ...uploads, blobSha: () => "b1" },
    );

    expect(entries.map((e) => e.sha)).toEqual([null, "b1"]);
  });

  it("asks for a blob only for the paths that carry content", () => {
    const asked: string[] = [];
    treeWriteEntries(
      [
        { path: "A.json", deleted: true },
        { path: "B.json", content: "{}\n" },
        { path: "C.json", copyFromRef: "base" },
      ],
      {
        blobSha: (change) => {
          asked.push(change.path);
          return "b1";
        },
        copySource: () => ({ sha: "c1", mode: "100644" }),
      },
    );

    expect(asked).toEqual(["B.json"]);
  });

  it("points a copy at the sha already in the source ref's tree", () => {
    const entries = treeWriteEntries(
      [{ path: "A.json", copyFromRef: "merge-base" }],
      {
        ...uploads,
        copySource: (ref, path) =>
          ref === "merge-base" && path === "A.json"
            ? { sha: "existing", mode: "100644" }
            : null,
      },
    );

    expect(entries).toEqual([
      { path: "A.json", mode: "100644", type: "blob", sha: "existing" },
    ]);
  });

  it("carries the source entry's mode through a copy, so an executable file stays executable", () => {
    const entries = treeWriteEntries(
      [{ path: "run.sh", copyFromRef: "merge-base" }],
      { ...uploads, copySource: () => ({ sha: "s", mode: "100755" }) },
    );

    expect(entries[0]?.mode).toBe("100755");
  });

  it("keeps a symlink a symlink rather than folding it into a regular file", () => {
    const entries = treeWriteEntries([{ path: "link", copyFromRef: "r" }], {
      ...uploads,
      copySource: () => ({ sha: "s", mode: "120000" }),
    });

    expect(entries[0]?.mode).toBe("120000");
  });

  it("takes the change's mode over the source's when it states one", () => {
    const entries = treeWriteEntries(
      [
        { path: "run.sh", content: "#!/bin/sh\n", mode: "100755" },
        { path: "copied.sh", copyFromRef: "r", mode: "100644" },
      ],
      { ...uploads, copySource: () => ({ sha: "s", mode: "100755" }) },
    );

    expect(entries.map((e) => e.mode)).toEqual(["100755", "100644"]);
  });

  it("fails loud when a copy source is not there, rather than deleting the path", () => {
    expect(() =>
      treeWriteEntries([{ path: "Gone.json", copyFromRef: "r" }], uploads),
    ).toThrow(/does not exist at r/);
  });

  it("rejects an empty path", () => {
    expect(() =>
      treeWriteEntries([{ path: "", content: "{}" }], uploads),
    ).toThrow(/cannot be empty/);
  });

  it("rejects a path exceeding maximum length", () => {
    const longPath = "a".repeat(1025);
    expect(() =>
      treeWriteEntries([{ path: longPath, content: "{}" }], uploads),
    ).toThrow(/exceeds maximum length/);
  });

  it("rejects a path containing null bytes", () => {
    expect(() =>
      treeWriteEntries([{ path: "a\0b.json", content: "{}" }], uploads),
    ).toThrow(/cannot contain null bytes/);
  });

  it("rejects reserved Git file names", () => {
    for (const reserved of [".gitmodules"]) {
      expect(() =>
        treeWriteEntries([{ path: reserved, content: "{}" }], uploads),
      ).toThrow(/reserved Git file name/);

      expect(() =>
        treeWriteEntries([{ path: `dir/${reserved}`, content: "{}" }], uploads),
      ).toThrow(/reserved Git file name/);
    }
  });
});

describe("mapGithubPull", () => {
  it("reports a merged pull as merged, not closed", () => {
    expect(
      mapGithubPull({
        number: 7,
        html_url: "https://github.example/o/r/pull/7",
        title: "Publish draft",
        state: "closed",
        merged: true,
      }),
    ).toEqual({
      number: 7,
      url: "https://github.example/o/r/pull/7",
      title: "Publish draft",
      state: "merged",
    });
  });

  it("defaults to open for a response that omits the state", () => {
    const pull = mapGithubPull({
      number: 1,
      html_url: "https://github.example/o/r/pull/1",
    });
    expect(pull.state).toBe("open");
    expect(pull.title).toBe("");
  });

  it("keeps a closed-but-unmerged pull closed", () => {
    expect(
      mapGithubPull({
        number: 2,
        html_url: "u",
        state: "closed",
        merged: false,
      }).state,
    ).toBe("closed");
  });
});

describe("contentOperation", () => {
  it.each([
    ["GET", "", "GET /repo"],
    ["GET", "/git/trees/abc123?recursive=1", "GET /git/trees"],
    ["POST", "/git/blobs", "POST /git/blobs"],
    ["PATCH", "/git/refs/heads/feat/some-branch", "PATCH /git/refs"],
    ["GET", "/contents/.deco/blocks/a.json?ref=main", "GET /contents"],
    ["GET", "/compare/main...feat/x", "GET /compare"],
    ["GET", "/pulls?state=open&head=deco-sites:x", "GET /pulls"],
    ["GET", "/branches/main", "GET /branches"],
  ])("%s %s -> %s", (method, path, expected) => {
    expect(contentOperation(method, path)).toBe(expected);
  });
});

describe("GithubContentClient.commitFiles with inline content", () => {
  const blobUploads: number[] = [];
  let treeBody: { tree: Array<Record<string, unknown>> } | null = null;
  let server: ReturnType<typeof Bun.serve>;
  const previousBase = process.env.GITHUB_API_BASE_URL;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const { pathname } = new URL(req.url);
        const body = req.method === "GET" ? null : await req.json();
        if (pathname.endsWith("/git/blobs")) {
          blobUploads.push((body as { content: string }).content.length);
          return Response.json({ sha: `blob${blobUploads.length}` });
        }
        if (pathname.endsWith("/git/trees")) {
          treeBody = body as typeof treeBody;
          return Response.json({ sha: "tree1" });
        }
        if (pathname.endsWith("/git/commits")) {
          return Response.json({ sha: "commit1" });
        }
        if (pathname.includes("/git/commits/")) {
          return Response.json({ tree: { sha: "tree0" } });
        }
        if (pathname.includes("/git/refs/heads/")) return Response.json({});
        return new Response(null, { status: 404 });
      },
    });
    process.env.GITHUB_API_BASE_URL = server.url.origin;
  });

  afterAll(() => {
    server.stop(true);
    if (previousBase === undefined) delete process.env.GITHUB_API_BASE_URL;
    else process.env.GITHUB_API_BASE_URL = previousBase;
  });

  it("uploads only a file over the inline cap as its own blob", async () => {
    const client = new GithubContentClient({
      repo: { provider: "github", host: "github.com", path: "acme/site" },
      tokenSource: {
        kind: "installation",
        get: async () => ({
          token: "t",
          kind: "installation",
          expiresAt: null,
        }),
      },
    });
    const big = "x".repeat(1024 * 1024 + 1);
    const { sha } = await client.commitFiles({
      branch: "feature",
      message: "save",
      expectedHead: "head0",
      inlineContent: true,
      changes: [
        { path: ".deco/blocks/Header.json", content: '{"a":1}' },
        { path: ".deco/blocks.gen.json", content: big },
      ],
    });

    expect(sha).toBe("commit1");
    expect(blobUploads).toEqual([big.length]);
    expect(treeBody?.tree).toEqual([
      {
        path: ".deco/blocks/Header.json",
        mode: "100644",
        type: "blob",
        content: '{"a":1}',
      },
      {
        path: ".deco/blocks.gen.json",
        mode: "100644",
        type: "blob",
        sha: "blob1",
      },
    ]);
  });
});

describe("GithubContentClient tree reads across requests", () => {
  const head = "a".repeat(40);
  /** A commit whose `.deco/` has more children than the contents API lists. */
  const crowded = "b".repeat(40);
  const root = "1".repeat(40);
  const deco = "2".repeat(40);
  const blocks = "3".repeat(40);
  const gets: string[] = [];
  let server: ReturnType<typeof Bun.serve>;
  const previousBase = process.env.GITHUB_API_BASE_URL;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const { pathname, searchParams } = new URL(req.url);
        gets.push(pathname);
        if (
          pathname.endsWith(`/git/commits/${head}`) ||
          pathname.endsWith(`/git/commits/${crowded}`)
        ) {
          return Response.json({ tree: { sha: root } });
        }
        const ref = searchParams.get("ref");
        if (pathname.endsWith("/contents/.deco") && ref === crowded) {
          return Response.json(
            Array.from({ length: 1000 }, (_, i) => ({
              name: `${i}.json`,
              type: "file",
              sha: "f",
              size: 1,
            })),
          );
        }
        if (
          pathname.endsWith("/contents/.deco") &&
          (ref === head || ref === "main")
        ) {
          return Response.json([
            { name: "blocks.gen.json", type: "file", sha: "g1", size: 9 },
            { name: "blocks", type: "dir", sha: blocks, size: 0 },
          ]);
        }
        const tree = (entries: Array<Record<string, unknown>>) =>
          Response.json({ tree: entries, truncated: false });
        if (pathname.endsWith(`/git/trees/${root}`)) {
          return tree([
            { path: ".deco", mode: "040000", type: "tree", sha: deco },
          ]);
        }
        if (pathname.endsWith(`/git/trees/${deco}`)) {
          return tree([
            { path: "blocks", mode: "040000", type: "tree", sha: blocks },
          ]);
        }
        if (pathname.endsWith(`/git/trees/${blocks}`)) {
          return tree([
            {
              path: "Header.json",
              mode: "100644",
              type: "blob",
              sha: "b1",
              size: 2,
            },
          ]);
        }
        return Response.json({ message: "Not Found" }, { status: 404 });
      },
    });
    process.env.GITHUB_API_BASE_URL = server.url.origin;
  });

  afterAll(() => {
    server.stop(true);
    if (previousBase === undefined) delete process.env.GITHUB_API_BASE_URL;
    else process.env.GITHUB_API_BASE_URL = previousBase;
  });

  const newClient = (token = "t") =>
    new GithubContentClient({
      repo: { provider: "github", host: "github.com", path: "acme/cache-site" },
      tokenSource: {
        kind: "installation",
        get: async () => ({
          token,
          kind: "installation",
          expiresAt: null,
        }),
      },
    });

  const header: TreeEntry & { mode: string } = {
    path: ".deco/blocks/Header.json",
    sha: "b1",
    type: "blob",
    mode: "100644",
    size: 2,
  };

  it("lists a head's content in two calls, once and not once per request", async () => {
    const expected: TreeEntry[] = [
      { path: ".deco/blocks.gen.json", sha: "g1", type: "blob", size: 9 },
      header,
    ];
    expect(await newClient().listDecofileEntries(head, null)).toEqual(expected);
    expect(gets.map((p) => p.split("/cache-site")[1])).toEqual([
      "/contents/.deco",
      `/git/trees/${blocks}`,
    ]);
    expect(await newClient().listDecofileEntries(head, null)).toEqual(expected);
    expect(gets).toHaveLength(2);
  });

  it("walks the trees when the contents listing may be cut short", async () => {
    expect(await newClient().listDecofileEntries(crowded, null)).toEqual([
      header,
    ]);
  });

  it("is empty for a project without a .deco directory", async () => {
    expect(await newClient().listDecofileEntries(head, "apps/none")).toEqual(
      [],
    );
  });

  it("fails on a commit GitHub does not see yet, rather than reading it as empty", async () => {
    await expect(
      newClient().listDecofileEntries("c".repeat(40), null),
    ).rejects.toThrow("Not Found");
  });

  it("never serves one credential's reads to another", async () => {
    await newClient().listDecofileEntries(head, null);
    gets.length = 0;
    await newClient("other").listDecofileEntries(head, null);
    expect(gets).toHaveLength(2);
  });

  it("shares one read between concurrent misses", async () => {
    gets.length = 0;
    await Promise.all([
      newClient("concurrent").listDecofileEntries(head, null),
      newClient("concurrent").listDecofileEntries(head, null),
    ]);
    expect(gets).toHaveLength(2);
  });

  it("never caches a listing read by branch name", async () => {
    gets.length = 0;
    await newClient().listDecofileEntries("main", null);
    await newClient().listDecofileEntries("main", null);
    expect(gets.filter((p) => p.endsWith("/contents/.deco"))).toHaveLength(2);
  });
});
