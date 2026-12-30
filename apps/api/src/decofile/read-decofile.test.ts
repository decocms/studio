import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoContentClient, TreeEntry } from "@/git-providers";
import { resetDecofileDiskCacheForTests } from "./disk-cache";
import {
  aliasPathsForKey,
  blockEntriesInTree,
  blocksDirPath,
  gitBlobSha,
  type DecofileDocument,
  primeBlobCache,
  readDecofileSnapshot,
  streamDocument,
} from "./read-decofile";

function blob(path: string): TreeEntry {
  return { path, type: "blob", sha: `sha-${path}` };
}

describe("streamDocument releases the document", () => {
  // Two chunks, so an auto-pulled stream leaves the read suspended mid-document
  // (where the production handle sits when a body is dropped).
  function fakeDoc(): DecofileDocument & { closes: number } {
    const enc = new TextEncoder();
    const doc = {
      closes: 0,
      size: 7,
      previewMembers: "",
      chunks: async function* () {
        yield enc.encode('{"a"');
        yield enc.encode(":1}");
      },
      close: async () => {
        doc.closes++;
      },
    };
    return doc;
  }
  const tick = () => new Promise((r) => setTimeout(r, 10));

  it("closes on abort after the stream auto-pulled into the document", async () => {
    const doc = fakeDoc();
    const ac = new AbortController();
    streamDocument(doc, { signal: ac.signal }); // body dropped, never read
    await tick();
    expect(doc.closes).toBe(0);
    ac.abort();
    await tick();
    expect(doc.closes).toBeGreaterThan(0);
  });

  it("closes when the signal is already aborted", async () => {
    const doc = fakeDoc();
    streamDocument(doc, { signal: AbortSignal.abort() });
    await tick();
    expect(doc.closes).toBeGreaterThan(0);
  });

  it("closes on cancel mid-read", async () => {
    const doc = fakeDoc();
    const reader = streamDocument(doc, {}).getReader();
    await reader.read();
    await reader.cancel();
    expect(doc.closes).toBeGreaterThan(0);
  });

  it("closes after a full read", async () => {
    const doc = fakeDoc();
    const text = await new Response(streamDocument(doc, {})).text();
    expect(text).toBe('{"a":1}');
    expect(doc.closes).toBeGreaterThan(0);
  });
});

describe("readDecofileSnapshot on a site whose cache is missing a few blocks", () => {
  const ENV = [
    "FAST_PREVIEW_CACHE_DIR",
    "FAST_PREVIEW_CACHE_FREE_FLOOR_BYTES",
  ] as const;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "read-decofile-test-"));
    Bun.env.FAST_PREVIEW_CACHE_DIR = dir;
    Bun.env.FAST_PREVIEW_CACHE_FREE_FLOOR_BYTES = "0";
    resetDecofileDiskCacheForTests();
  });
  afterEach(() => {
    for (const key of ENV) delete Bun.env[key];
    resetDecofileDiskCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  /** 240 blocks in path order, every tenth one missing from the cache, so
   * neighbours in the merge rarely miss together. The first two that miss,
   * block-009 and block-019, have the same content. */
  async function site(readBlob: (text: string) => Promise<string>) {
    const repo = {
      provider: "github",
      host: "github.com",
      path: "acme/site",
    } as const;
    const texts = Array.from({ length: 240 }, (_, n) =>
      JSON.stringify({ n: n === 19 ? 9 : n }),
    );
    const missing = texts.filter((_, n) => n % 10 === 9);
    for (const text of texts) {
      if (!missing.includes(text)) await primeBlobCache(repo, text);
    }
    const bySha = new Map(texts.map((text) => [gitBlobSha(text), text]));
    const downloads: string[] = [];
    const client = {
      repo,
      getBranch: async () => ({ sha: "a".repeat(40) }),
      getArchive: async () => null,
      listDecofileEntries: async (): Promise<TreeEntry[]> =>
        texts.map((text, n) => ({
          path: `.deco/blocks/block-${String(n).padStart(3, "0")}.json`,
          type: "blob",
          sha: gitBlobSha(text),
          size: text.length,
        })),
      readBlob: async (sha: string) => {
        const text = bySha.get(sha)!;
        downloads.push(text);
        return readBlob(text);
      },
    } as unknown as RepoContentClient;
    const read = async () => {
      const snapshot = await readDecofileSnapshot(client, "draft", null);
      const doc = await snapshot.open({ version: snapshot.sha, pending: [] });
      return new Response(streamDocument(doc, {})).json();
    };
    return { texts, missing, downloads, read };
  }

  it("downloads each content once, side by side, and keeps the order", async () => {
    let now = 0;
    let most = 0;
    // The first ones wait for twelve to start, so a slow machine counts the
    // same. If they never do, the count says so.
    const twelve = Promise.withResolvers<void>();
    const giveUp = setTimeout(twelve.resolve, 2000);
    const { texts, missing, downloads, read } = await site(async (text) => {
      most = Math.max(most, ++now);
      if (now === 12) twelve.resolve();
      await twelve.promise;
      await new Promise((resolve) => setTimeout(resolve, 5));
      now--;
      return text;
    });
    const merged = (await read()) as Record<string, unknown>;
    clearTimeout(giveUp);
    expect(Object.values(merged).map((block) => JSON.stringify(block))).toEqual(
      texts,
    );
    expect(downloads.toSorted()).toEqual([...new Set(missing)].toSorted());
    expect(most).toBe(12);
  });

  it("fails when one of them can't be read", async () => {
    const { read } = await site(async (text) => {
      if (text === '{"n":9}') throw new Error("GitHub said no");
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("a later block failed too");
    });
    await expect(read()).rejects.toThrow("GitHub said no");
    // The later ones fail with nobody waiting for them.
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
});

describe("blocksDirPath", () => {
  it("handles root and nested projects", () => {
    expect(blocksDirPath(null)).toBe(".deco/blocks");
    expect(blocksDirPath("apps/site")).toBe("apps/site/.deco/blocks");
  });
});

describe("blockEntriesInTree", () => {
  it("keeps only direct .json children of the blocks dir", () => {
    const tree: TreeEntry[] = [
      blob(".deco/blocks/Header.json"),
      blob(".deco/blocks/Upper.JSON"),
      blob(".deco/blocks/nested/deep.json"),
      blob(".deco/blocks/readme.md"),
      blob(".deco/blocks.gen.json"),
      blob("src/index.ts"),
      { path: ".deco/blocks", type: "tree", sha: "t" },
    ];
    const stems = blockEntriesInTree(tree, null).map((e) => e.stem);
    expect(stems.sort()).toEqual(["Header", "Upper"]);
  });

  it("scopes to the package path", () => {
    const tree: TreeEntry[] = [
      blob(".deco/blocks/root.json"),
      blob("apps/site/.deco/blocks/nested.json"),
    ];
    expect(blockEntriesInTree(tree, "apps/site").map((e) => e.stem)).toEqual([
      "nested",
    ]);
    expect(blockEntriesInTree(tree, null).map((e) => e.stem)).toEqual(["root"]);
  });
});

describe("aliasPathsForKey", () => {
  it("finds every spelling that single-decodes to the key, sorted", () => {
    const entries = [
      // A single-decode: %2520 keeps its %20; %20 becomes a space — distinct keys.
      { stem: "Compre%2520Junto", path: ".deco/blocks/Compre%2520Junto.json" },
      { stem: "Compre%20Junto", path: ".deco/blocks/Compre%20Junto.json" },
      // Case-varied hex both decode to "A/B" — genuine twins.
      { stem: "A%2FB", path: ".deco/blocks/A%2FB.json" },
      { stem: "A%2fB", path: ".deco/blocks/A%2fB.json" },
    ];
    expect(aliasPathsForKey(entries, "Compre Junto")).toEqual([
      ".deco/blocks/Compre%20Junto.json",
    ]);
    expect(aliasPathsForKey(entries, "Compre%20Junto")).toEqual([
      ".deco/blocks/Compre%2520Junto.json",
    ]);
    expect(aliasPathsForKey(entries, "A/B")).toEqual([
      ".deco/blocks/A%2FB.json",
      ".deco/blocks/A%2fB.json",
    ]);
    expect(aliasPathsForKey(entries, "missing")).toEqual([]);
  });
});

describe("gitBlobSha", () => {
  /** The object ids git itself produces — the cache is keyed by the sha the
   *  provider's tree listing reports, so a mismatch is a silent cache miss. */
  it("matches git's blob hashing, including for an empty file", () => {
    expect(gitBlobSha("")).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    expect(gitBlobSha("hello\n")).toBe(
      "ce013625030ba8dba906f756967f9e9ca394464a",
    );
  });

  it("hashes byte length, not code-point length", () => {
    expect(gitBlobSha("é")).toBe(gitBlobSha("\u00e9"));
    expect(gitBlobSha("é")).not.toBe(gitBlobSha("e"));
  });
});
