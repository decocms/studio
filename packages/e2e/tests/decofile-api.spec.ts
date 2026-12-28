/**
 * End-to-end tests for the sandbox-less decofile API:
 *
 *   GET    /api/:org/decofile/:virtualMcpId/:branch           read (session OR ?token=)
 *   PATCH  /api/:org/decofile/:virtualMcpId/:branch           write blocks (session)
 *   POST   /api/:org/decofile/:virtualMcpId/:branch/publish   merge into default (session)
 *   GET    /api/:org/decofile/:virtualMcpId/:branch/status    drift vs default (session)
 *
 * All GitHub traffic lands on the local Git Data stub (fixtures/github-stub.ts,
 * wired via GITHUB_API_BASE_URL in the Playwright config) — nothing reaches
 * api.github.com. The GitHub token mint is short-circuited by pre-seeding an
 * unexpired downstream token on the repo-scoped child connection (the same
 * recipe github-import-repo-scope.spec.ts uses).
 *
 * Contract shapes are INLINED here (black-box suite — no app imports):
 *   - GET body (session): { version: <head sha>, token: <draft token>,
 *     apiHost: <authority serving this API>, decofile: {...} }
 *     where decofile keys are the percent-DECODED (until stable) stems of
 *     `.deco/blocks/*.json` files at the branch head.
 *   - If-None-Match on `"<head sha>"` or on a session read's ETag -> 304.
 *   - PATCH writes land as ONE commit per request batch, blocks serialized as
 *     pretty-printed JSON + trailing newline; deleting a key removes EVERY
 *     alias file whose stem decodes to that key.
 *   - PATCH `expect: { <key>: <fingerprint> | null }` names the block version
 *     the edit was made against: sha-256 hex of the block's JSON with keys
 *     sorted at every depth, `null` for "no such block". A mismatch is a 409
 *     `{ code: "block-conflict", blocks }` and writes nothing.
 */

import { createHash, randomUUID } from "node:crypto";
import { signUpViaApi } from "../fixtures/auth-api";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { connectDevDb } from "../fixtures/db";
import {
  commitStubFiles,
  createFastPreviewProject,
  type FastPreviewProject,
  inspectStubRepo,
  seedStubRepo,
  uniqueOwner,
} from "../fixtures/fast-preview";
import { expect, newApiContext, test } from "../fixtures/test";

/** Serialization the decofile writer uses for a block file. */
const blockFileContent = (value: unknown): string =>
  `${JSON.stringify(value, null, 2)}\n`;

/** Block fingerprint for PATCH `expect`: sha-256 of key-sorted JSON. */
const blockFingerprint = (value: unknown): string =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_key, v: unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              ),
            )
          : v,
      ),
    )
    .digest("hex");

interface DecofileGetBody {
  version: string;
  token?: string;
  apiHost?: string;
  decofile: Record<string, unknown>;
}

const decofileUrl = (p: FastPreviewProject, branch: string): string =>
  `/api/${p.org}/decofile/${p.vmcpId}/${branch}`;

test.describe("decofile API", () => {
  test("session GET on a nonexistent branch creates it from the default head; anonymous stays 404", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const owner = uniqueOwner();
      const project = await createFastPreviewProject(ctx, user.orgSlug, {
        owner,
        repo: "site",
      });
      await seedStubRepo(ctx, {
        owner,
        repo: "site",
        defaultBranch: "main",
        branches: {
          main: { files: { ".deco/blocks/Hero.json": '{"n":1}\n' } },
        },
      });

      // Thread-scoped branches are minted client-side; the first editor read
      // materializes them on GitHub from the default head.
      const url = decofileUrl(project, "thread-minted-branch");
      const first = await ctx.get(url);
      expect(first.status()).toBe(200);
      const body = (await first.json()) as DecofileGetBody;
      expect(body.decofile["Hero"]).toEqual({ n: 1 });

      const admin = await inspectStubRepo(ctx, owner, "site");
      expect(admin.refs["thread-minted-branch"]).toBe(admin.refs["main"]);

      // Anonymous (token) reads never create branches: a draft pull of a
      // missing branch must 404 to the published fallback. The token is
      // branch-scoped, so mint one for the missing branch via a session GET
      // of ANOTHER branch and expect the scope mismatch to 401 instead —
      // and a well-scoped token for a still-missing branch cannot exist
      // through the public surface at all.
      const anon = await newApiContext(playwright);
      try {
        const foreign = await anon.get(
          `${decofileUrl(project, "never-touched")}?token=${encodeURIComponent(body.token as string)}`,
        );
        // Token was scoped to "thread-minted-branch", not "never-touched".
        expect(foreign.status()).toBe(401);
      } finally {
        await anon.dispose();
      }
    } finally {
      await ctx.dispose();
    }
  });

  test("404 for unknown virtual MCP and for projects without the Fast Preview gate", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;

      // Unknown vmcp id.
      const unknown = await ctx.get(
        `/api/${org}/decofile/${randomUUID()}/main`,
      );
      expect(unknown.status()).toBe(404);
      expect(await unknown.json()).toEqual({ error: "Virtual MCP not found" });

      // Existing vmcp with no preview server URL: nothing to render against.
      const bare = await callSelfMcpTool<{ item: { id: string } }>(
        ctx,
        org,
        "COLLECTION_VIRTUAL_MCP_CREATE",
        { data: { title: `no-gate ${Date.now()}`, connections: [] } },
      );
      const gated = await ctx.get(`/api/${org}/decofile/${bare.item.id}/main`);
      expect(gated.status()).toBe(404);
      expect(await gated.json()).toEqual({
        error: "Project has no preview server configured",
      });

      // The flag alone gates nothing — the URL is what the CMS runtime needs.
      const flagOnly = await callSelfMcpTool<{ item: { id: string } }>(
        ctx,
        org,
        "COLLECTION_VIRTUAL_MCP_CREATE",
        {
          data: {
            title: `flag-only ${Date.now()}`,
            metadata: { fastPreview: true },
            connections: [],
          },
        },
      );
      // Legacy `productionUrl` key satisfies the URL term (dual-read): with no
      // repository the NEXT failure surfaces instead of the URL-less 404.
      const legacyKey = await callSelfMcpTool<{ item: { id: string } }>(
        ctx,
        org,
        "COLLECTION_VIRTUAL_MCP_CREATE",
        {
          data: {
            title: `legacy-key ${Date.now()}`,
            metadata: {
              fastPreview: true,
              productionUrl: "https://legacy.example.com",
            },
            connections: [],
          },
        },
      );
      const legacyRes = await ctx.get(
        `/api/${org}/decofile/${legacyKey.item.id}/main`,
      );
      expect(legacyRes.status()).toBe(404);
      expect(await legacyRes.json()).toEqual({
        error: "Project has no repository",
        code: "no_repository",
      });

      const flagOnlyRes = await ctx.get(
        `/api/${org}/decofile/${flagOnly.item.id}/main`,
      );
      expect(flagOnlyRes.status()).toBe(404);
      expect(await flagOnlyRes.json()).toEqual({
        error: "Project has no preview server configured",
      });

      // The switch is a creation-time default, not a data-plane gate.
      const urlNoFlag = await callSelfMcpTool<{ item: { id: string } }>(
        ctx,
        org,
        "COLLECTION_VIRTUAL_MCP_CREATE",
        {
          data: {
            title: `url-no-flag ${Date.now()}`,
            metadata: {
              fastPreview: false,
              previewServerUrl: "https://url-no-flag.example.com",
            },
            connections: [],
          },
        },
      );
      const urlNoFlagRes = await ctx.get(
        `/api/${org}/decofile/${urlNoFlag.item.id}/main`,
      );
      expect(urlNoFlagRes.status()).toBe(404);
      expect(await urlNoFlagRes.json()).toEqual({
        error: "Project has no repository",
        code: "no_repository",
      });
    } finally {
      await ctx.dispose();
    }
  });

  test("GET merges blocks (decoded keys), echoes ETag, honors If-None-Match, and enforces token/membership auth", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    const anon = await newApiContext(playwright); // cookie-less
    const outsider = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      const heroBlock = {
        __resolveType: "site/sections/Hero.tsx",
        title: "Welcome",
      };
      const compreBlock = {
        __resolveType: "site/sections/CompreJunto.tsx",
      };
      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: {
          main: {
            files: {
              // Pretty-printed block: the merge splices raw contents, so the
              // merged document must still parse.
              ".deco/blocks/Hero.json": blockFileContent(heroBlock),
              // Double-encoded stem: single-decode keeps its `%20` in the key.
              ".deco/blocks/Compre%2520Junto.json": JSON.stringify(compreBlock),
              // Non-block file: must not leak into the decofile.
              "README.md": "# hi\n",
            },
          },
        },
      });

      const project = await createFastPreviewProject(ctx, org, { owner, repo });
      const url = decofileUrl(project, "main");

      const res = await ctx.get(url);
      expect(res.status()).toBe(200);
      const body = (await res.json()) as DecofileGetBody;
      expect(body.version).toMatch(/^[0-9a-f]{40}$/);
      expect(typeof body.token).toBe("string");
      // The API reports the authority it is reachable on, so the editor can
      // build a draft pointer the preview server can pull from.
      expect(body.apiHost).toMatch(/^[\w.-]+(:\d+)?$/);
      expect(body.decofile["Hero"]).toEqual(heroBlock);
      // Double-encoded stem → single-decode key keeps the `%20` (the runtime's form).
      expect(body.decofile["Compre%20Junto"]).toEqual(compreBlock);
      expect(Object.keys(body.decofile).sort()).toEqual([
        "Compre%20Junto",
        "Hero",
      ]);

      // Conditional re-read on the same head: 304, no body.
      const cached = await ctx.get(url, {
        headers: { "if-none-match": `"${body.version}"` },
      });
      expect(cached.status()).toBe(304);
      expect((await cached.body()).length).toBe(0);

      // The tag as a browser holds it once the edge compressed the response,
      // answered with a grant of its own: the kept body's may have expired.
      expect(res.headers()["cache-control"]).toBe("private, no-cache");
      const kept = await ctx.get(url, {
        headers: { "if-none-match": `W/${res.headers()["etag"]}` },
      });
      expect(kept.status()).toBe(304);
      const freshToken = kept.headers()["x-deco-draft-token"]!;
      const pulled = await anon.get(
        `${url}?token=${encodeURIComponent(freshToken)}`,
      );
      expect(pulled.status()).toBe(200);
      expect(pulled.headers()["cache-control"]).toBe("no-store");

      // Anonymous without token: 401.
      const noToken = await anon.get(url);
      expect(noToken.status()).toBe(401);

      // Anonymous with the session-issued draft token: 200 with the BARE
      // decofile map — the production runtime JSON-parses the body and
      // snapshots it over the base blocks verbatim, so wrapper keys
      // (version/token) would become bogus "blocks" and blank the draft.
      // The version still travels as the ETag.
      const token = body.token as string;
      const withToken = await anon.get(
        `${url}?token=${encodeURIComponent(token)}`,
      );
      expect(withToken.status()).toBe(200);
      expect(withToken.headers()["etag"]).toBe(`"${body.version}"`);
      const anonBody = (await withToken.json()) as Record<string, unknown>;
      expect(anonBody.version).toBeUndefined();
      expect(anonBody.token).toBeUndefined();
      expect(anonBody["Hero"]).toEqual(heroBlock);

      // A second GET of the same head must be BYTE-identical — the merged
      // document is cached and served as stored bytes, never re-parsed or
      // re-serialized (a serialization drift would break preview-side ETag
      // and content diffing).
      const secondRead = await anon.get(
        `${url}?token=${encodeURIComponent(token)}`,
      );
      expect(secondRead.status()).toBe(200);
      expect((await secondRead.body()).equals(await withToken.body())).toBe(
        true,
      );

      // Anonymous with a garbage token: 401.
      const garbage = await anon.get(`${url}?token=garbage.garbage`);
      expect(garbage.status()).toBe(401);

      // A signed-in NON-member of the org: 403 from resolveOrgFromPath.
      await signUpViaApi(outsider);
      const crossTenant = await outsider.get(url);
      expect(crossTenant.status()).toBe(403);
    } finally {
      await ctx.dispose();
      await anon.dispose();
      await outsider.dispose();
    }
  });

  test("GET drops a block that is not valid JSON instead of returning an unparseable body", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      const heroBlock = {
        __resolveType: "site/sections/Hero.tsx",
        title: "Welcome",
      };
      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: {
          main: {
            files: {
              ".deco/blocks/Hero.json": blockFileContent(heroBlock),
              // Raw `.tsx` source spliced in would make the whole body unparseable.
              ".deco/blocks/Broken.json": "import { H } from './x'",
            },
          },
        },
      });

      const project = await createFastPreviewProject(ctx, org, { owner, repo });
      const res = await ctx.get(decofileUrl(project, "main"));

      // 200 with a parseable body — not an unparseable 200 that wedges the editor.
      expect(res.status()).toBe(200);
      const body = (await res.json()) as DecofileGetBody;
      // The valid block survives; the corrupt one is dropped, not merged.
      expect(body.decofile["Hero"]).toEqual(heroBlock);
      expect(Object.keys(body.decofile)).toEqual(["Hero"]);
    } finally {
      await ctx.dispose();
    }
  });

  test("GET exposes a %20-bearing key under the form the runtime resolves", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      const homePage = { __resolveType: "website/pages/Page.tsx" };
      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: {
          main: {
            files: {
              // Key `pages-Home%20Page-40404`, stored double-encoded on disk.
              ".deco/blocks/pages-Home%2520Page-40404.json":
                blockFileContent(homePage),
            },
          },
        },
      });

      const project = await createFastPreviewProject(ctx, org, { owner, repo });
      const res = await ctx.get(decofileUrl(project, "main"));

      expect(res.status()).toBe(200);
      const body = (await res.json()) as DecofileGetBody;
      // Single-decode key = the runtime's form; not over-decoded to a space.
      expect(Object.keys(body.decofile)).toEqual(["pages-Home%20Page-40404"]);
      expect(body.decofile["pages-Home%20Page-40404"]).toEqual(homePage);
    } finally {
      await ctx.dispose();
    }
  });

  test("legacy repo children (repoScope.sourceConnectionId) read through the mint path", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const owner = uniqueOwner();
      const repo = "site";
      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: {
          main: { files: { ".deco/blocks/Hero.json": '{"n":1}\n' } },
        },
      });

      const project = await createFastPreviewProject(ctx, user.orgSlug, {
        owner,
        repo,
        repoScopeMode: "legacy-mint",
      });

      const res = await ctx.get(decofileUrl(project, "main"));
      expect(res.status()).toBe(200);
      const body = (await res.json()) as DecofileGetBody;
      expect(body.decofile["Hero"]).toEqual({ n: 1 });
    } finally {
      await ctx.dispose();
    }
  });

  test("cold read of a many-block repo succeeds via the blob fallback (the stub serves no tarballs)", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const owner = uniqueOwner();
      const repo = "site";

      // Above the server's cold-read threshold (50 cache-missing blobs) the
      // API prefers ONE tarball download over per-blob fetches. The stub has
      // no tarball endpoint, so this read exercises the fallback: tarball
      // 404s, the server degrades to bounded per-blob fetches, and the full
      // document still comes back. (The tar-subprocess happy path cannot run
      // against the stub; it is covered by the live smoke against a real
      // repo.) Note the smaller repos in the other tests never cross the
      // threshold, so this is the only test that reaches the tarball branch.
      const blockFor = (i: number): Record<string, unknown> => ({
        __resolveType: `site/sections/Block${i}.tsx`,
        n: i,
      });
      const files: Record<string, string> = {};
      for (let i = 0; i < 60; i++) {
        files[`.deco/blocks/Block${i}.json`] = blockFileContent(blockFor(i));
      }
      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: { main: { files } },
      });
      const project = await createFastPreviewProject(ctx, user.orgSlug, {
        owner,
        repo,
      });

      const res = await ctx.get(decofileUrl(project, "main"));
      expect(res.status()).toBe(200);
      const body = (await res.json()) as DecofileGetBody;
      expect(Object.keys(body.decofile).length).toBe(60);
      expect(body.decofile["Block0"]).toEqual(blockFor(0));
      expect(body.decofile["Block42"]).toEqual(blockFor(42));
      expect(body.decofile["Block59"]).toEqual(blockFor(59));
    } finally {
      await ctx.dispose();
    }
  });

  test("PATCH set lands one pretty-printed commit and moves status drift", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: {
          main: { files: { ".deco/blocks/Hero.json": '{"title":"old"}' } },
          // No files -> the draft branch aliases the main head (zero drift).
          draft: null,
        },
      });
      const project = await createFastPreviewProject(ctx, org, { owner, repo });
      const url = decofileUrl(project, "draft");

      const before = (await (await ctx.get(url)).json()) as DecofileGetBody;
      const statusBefore = await ctx.get(`${url}/status`);
      expect(statusBefore.status()).toBe(200);
      expect(await statusBefore.json()).toEqual({
        baseBranch: "main",
        aheadBy: 0,
        behindBy: 0,
      });

      const commitsBefore = (await inspectStubRepo(ctx, owner, repo)).commits
        .length;

      const newHero = {
        __resolveType: "site/sections/Hero.tsx",
        title: "Fresh headline",
        cta: { label: "Buy", href: "/checkout" },
      };
      const patchRes = await ctx.patch(url, {
        data: { set: { Hero: newHero } },
      });
      expect(patchRes.status()).toBe(200);
      const patchBody = (await patchRes.json()) as {
        version: string;
        token: string;
      };
      expect(patchBody.version).toMatch(/^[0-9a-f]{40}$/);
      expect(patchBody.version).not.toBe(before.version);
      expect(typeof patchBody.token).toBe("string");

      const inspected = await inspectStubRepo(ctx, owner, repo);
      expect(inspected.commits.length).toBe(commitsBefore + 1);
      const lastCommit = inspected.commits[inspected.commits.length - 1];
      expect(lastCommit?.sha).toBe(patchBody.version);
      expect(lastCommit?.message).toContain("chore(decofile): update Hero");
      expect(inspected.branches["draft"]?.headSha).toBe(patchBody.version);
      expect(inspected.branches["draft"]?.files[".deco/blocks/Hero.json"]).toBe(
        blockFileContent(newHero),
      );
      // main untouched.
      expect(inspected.branches["main"]?.headSha).toBe(before.version);

      // A follow-up read reflects the new head and content.
      const after = (await (await ctx.get(url)).json()) as DecofileGetBody;
      expect(after.version).toBe(patchBody.version);
      expect(after.decofile["Hero"]).toEqual(newHero);

      const statusAfter = await ctx.get(`${url}/status`);
      expect(await statusAfter.json()).toEqual({
        baseBranch: "main",
        aheadBy: 1,
        behindBy: 0,
      });
    } finally {
      await ctx.dispose();
    }
  });

  test("PATCH with expect writes only over the block version the edit was made against", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const owner = uniqueOwner();
      const repo = "site";
      const loaded = {
        __resolveType: "site/sections/Header.tsx",
        menu: [{ label: "SSRio", href: "/new-in" }],
        shelf: { collection: "680" },
      };
      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: {
          main: {
            files: { ".deco/blocks/Header.json": blockFileContent(loaded) },
          },
          draft: null,
        },
      });
      const project = await createFastPreviewProject(ctx, user.orgSlug, {
        owner,
        repo,
      });
      const url = decofileUrl(project, "draft");

      // Another editor's change lands after this editor loaded the block.
      const published = {
        ...loaded,
        menu: [{ label: "SS Rio", href: "/new-in" }],
      };
      const other = await ctx.patch(url, {
        data: {
          set: { Header: published },
          expect: { Header: blockFingerprint(loaded) },
        },
      });
      expect(other.status()).toBe(200);
      const headAfterOther = (await inspectStubRepo(ctx, owner, repo)).branches[
        "draft"
      ]?.headSha;

      // The stale editor saves the whole block it loaded, plus its own edit.
      const stale = await ctx.patch(url, {
        data: {
          set: { Header: { ...loaded, shelf: { collection: "667" } } },
          expect: { Header: blockFingerprint(loaded) },
        },
      });
      expect(stale.status()).toBe(409);
      expect(await stale.json()).toMatchObject({
        code: "block-conflict",
        blocks: ["Header"],
      });
      const afterStale = await inspectStubRepo(ctx, owner, repo);
      expect(afterStale.branches["draft"]?.headSha).toBe(headAfterOther);
      expect(
        JSON.parse(
          afterStale.branches["draft"]?.files[
            ".deco/blocks/Header.json"
          ] as string,
        ),
      ).toEqual(published);

      // Redone against what the read now returns, the edit lands on top.
      const reread = (await (await ctx.get(url)).json()) as DecofileGetBody;
      const redone = await ctx.patch(url, {
        data: {
          set: { Header: { ...published, shelf: { collection: "667" } } },
          expect: { Header: blockFingerprint(reread.decofile["Header"]) },
        },
      });
      expect(redone.status()).toBe(200);
      const final = await inspectStubRepo(ctx, owner, repo);
      expect(
        JSON.parse(
          final.branches["draft"]?.files[".deco/blocks/Header.json"] as string,
        ),
      ).toEqual({ ...published, shelf: { collection: "667" } });

      // `null` means "I saw no such block": creating one is fine, replacing one is not.
      const created = await ctx.patch(url, {
        data: { set: { Banner: { title: "new" } }, expect: { Banner: null } },
      });
      expect(created.status()).toBe(200);
      const replaced = await ctx.patch(url, {
        data: { set: { Banner: { title: "again" } }, expect: { Banner: null } },
      });
      expect(replaced.status()).toBe(409);
    } finally {
      await ctx.dispose();
    }
  });

  test("PATCH rejects an expect for a block the patch does not touch, or a malformed fingerprint", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const owner = uniqueOwner();
      const repo = "site";
      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: {
          main: { files: { ".deco/blocks/Hero.json": '{"n":1}\n' } },
        },
      });
      const project = await createFastPreviewProject(ctx, user.orgSlug, {
        owner,
        repo,
      });
      const url = decofileUrl(project, "draft");

      const untouched = await ctx.patch(url, {
        data: { set: { Hero: { n: 2 } }, expect: { Footer: null } },
      });
      expect(untouched.status()).toBe(400);
      const malformed = await ctx.patch(url, {
        data: { set: { Hero: { n: 2 } }, expect: { Hero: "not-a-sha" } },
      });
      expect(malformed.status()).toBe(400);
    } finally {
      await ctx.dispose();
    }
  });

  test("large repo whose recursive tree read truncates still reads and writes blocks", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      const hero = { __resolveType: "site/sections/Hero.tsx", title: "old" };
      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        // A recursive read of this root tree 502s (GitHub's truncation cap).
        truncateRecursive: true,
        branches: {
          main: {
            files: {
              ".deco/blocks/Hero.json": blockFileContent(hero),
              // Non-block files a recursive read would drag in.
              "src/index.ts": "export const x = 1;\n",
              "package.json": '{"name":"site"}\n',
            },
          },
          draft: null,
        },
      });
      const project = await createFastPreviewProject(ctx, org, { owner, repo });
      const url = decofileUrl(project, "draft");

      // Read resolves the block via the scoped subtree walk, not a recursive read.
      const before = (await (await ctx.get(url)).json()) as DecofileGetBody;
      expect(before.decofile["Hero"]).toEqual(hero);

      // Write lands even though a recursive tree read would 502.
      const nextHero = { ...hero, title: "Fresh" };
      const patchRes = await ctx.patch(url, {
        data: { set: { Hero: nextHero } },
      });
      expect(patchRes.status()).toBe(200);
      const patchBody = (await patchRes.json()) as { version: string };
      expect(patchBody.version).toMatch(/^[0-9a-f]{40}$/);

      const inspected = await inspectStubRepo(ctx, owner, repo);
      expect(inspected.branches["draft"]?.files[".deco/blocks/Hero.json"]).toBe(
        blockFileContent(nextHero),
      );

      const after = (await (await ctx.get(url)).json()) as DecofileGetBody;
      expect(after.version).toBe(patchBody.version);
      expect(after.decofile["Hero"]).toEqual(nextHero);
    } finally {
      await ctx.dispose();
    }
  });

  test("PATCH accepts a slash-named page key (%2F) and stores it in a flat file", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: { main: { files: {} }, draft: { files: {} } },
      });
      const project = await createFastPreviewProject(ctx, org, { owner, repo });
      const url = decofileUrl(project, "draft");

      // Deco keys a slash-named page as `pages-Joias%2Fcolecao-<id>`, like `%20` for a space.
      const key = "pages-Joias%2Fcolecao%2Freligiosos%2Fcruz-862158";
      const page = {
        __resolveType: "website/pages/Page.tsx",
        name: "/religiosos/cruz",
        path: "/religiosos/cruz",
      };
      const patchRes = await ctx.patch(url, { data: { set: { [key]: page } } });
      expect(patchRes.status()).toBe(200);

      // The `%` is escaped in the on-disk stem — a single flat file, no escape.
      const stem = "pages-Joias%252Fcolecao%252Freligiosos%252Fcruz-862158";
      const inspected = await inspectStubRepo(ctx, owner, repo);
      expect(
        inspected.branches["draft"]?.files[`.deco/blocks/${stem}.json`],
      ).toBe(blockFileContent(page));

      // The key round-trips back through GET exactly as sent.
      const after = (await (await ctx.get(url)).json()) as DecofileGetBody;
      expect(after.decofile[key]).toEqual(page);
    } finally {
      await ctx.dispose();
    }
  });

  test("PATCH batches set+delete into one commit and delete removes every alias file", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: {
          main: { files: {} },
          draft: {
            files: {
              ".deco/blocks/Gone.json": '{"old":true}',
              // Case-varied hex twins that both single-decode to the key "A/B".
              ".deco/blocks/A%2FB.json": '{"variant":"upper"}',
              ".deco/blocks/A%2fB.json": '{"variant":"lower"}',
            },
          },
        },
      });
      const project = await createFastPreviewProject(ctx, org, { owner, repo });
      const url = decofileUrl(project, "draft");

      const commitsBefore = (await inspectStubRepo(ctx, owner, repo)).commits
        .length;

      // Batch: two sets + one delete must land as ONE commit.
      const banner = { __resolveType: "site/sections/Banner.tsx" };
      const footer = { __resolveType: "site/sections/Footer.tsx" };
      const batchRes = await ctx.patch(url, {
        data: { set: { Banner: banner, Footer: footer }, delete: ["Gone"] },
      });
      expect(batchRes.status()).toBe(200);
      const batchBody = (await batchRes.json()) as { version: string };

      let inspected = await inspectStubRepo(ctx, owner, repo);
      expect(inspected.commits.length).toBe(commitsBefore + 1);
      const batchCommit = inspected.commits[inspected.commits.length - 1];
      expect(batchCommit?.sha).toBe(batchBody.version);
      expect(batchCommit?.message).toContain("update Banner, Footer");
      expect(batchCommit?.message).toContain("delete Gone");
      const filesAfterBatch = inspected.branches["draft"]?.files ?? {};
      expect(filesAfterBatch[".deco/blocks/Banner.json"]).toBe(
        blockFileContent(banner),
      );
      expect(filesAfterBatch[".deco/blocks/Footer.json"]).toBe(
        blockFileContent(footer),
      );
      expect(filesAfterBatch[".deco/blocks/Gone.json"]).toBeUndefined();

      // Deleting "A/B" must remove BOTH hex spellings that decode to it.
      const deleteRes = await ctx.patch(url, { data: { delete: ["A/B"] } });
      expect(deleteRes.status()).toBe(200);

      inspected = await inspectStubRepo(ctx, owner, repo);
      expect(inspected.commits.length).toBe(commitsBefore + 2);
      const filesAfterDelete = inspected.branches["draft"]?.files ?? {};
      expect(filesAfterDelete[".deco/blocks/A%2FB.json"]).toBeUndefined();
      expect(filesAfterDelete[".deco/blocks/A%2fB.json"]).toBeUndefined();
      // The unrelated blocks survive.
      expect(filesAfterDelete[".deco/blocks/Banner.json"]).toBe(
        blockFileContent(banner),
      );
    } finally {
      await ctx.dispose();
    }
  });

  test("PATCH rejects unsafe keys, non-object blocks, and empty patches", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      await seedStubRepo(ctx, {
        owner,
        repo,
        branches: { main: { files: {} } },
      });
      const project = await createFastPreviewProject(ctx, org, { owner, repo });
      const url = decofileUrl(project, "main");

      const traversal = await ctx.patch(url, {
        data: { set: { "..": { hacked: true } } },
      });
      expect(traversal.status()).toBe(400);
      expect(((await traversal.json()) as { error: string }).error).toContain(
        "Invalid block key",
      );

      const traversalDelete = await ctx.patch(url, {
        data: { delete: ["../../etc/passwd"] },
      });
      expect(traversalDelete.status()).toBe(400);

      const nonObject = await ctx.patch(url, {
        data: { set: { Hero: "just a string" } },
      });
      expect(nonObject.status()).toBe(400);
      expect(((await nonObject.json()) as { error: string }).error).toContain(
        'Block "Hero" must be a JSON object',
      );

      const arrayBlock = await ctx.patch(url, {
        data: { set: { Hero: [1, 2, 3] } },
      });
      expect(arrayBlock.status()).toBe(400);

      const empty = await ctx.patch(url, { data: {} });
      expect(empty.status()).toBe(400);

      // No commit ever landed.
      const inspected = await inspectStubRepo(ctx, owner, repo);
      expect(inspected.commits.length).toBe(1); // the seed commit only
    } finally {
      await ctx.dispose();
    }
  });

  test("publish merges the branch into the default branch, then reports up-to-date", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      const promo = { __resolveType: "site/sections/Promo.tsx", off: 30 };
      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        branches: {
          main: { files: { ".deco/blocks/Hero.json": '{"title":"live"}' } },
          draft: {
            files: {
              ".deco/blocks/Hero.json": '{"title":"live"}',
              ".deco/blocks/Promo.json": blockFileContent(promo),
            },
          },
        },
      });
      const project = await createFastPreviewProject(ctx, org, { owner, repo });
      const url = decofileUrl(project, "draft");

      const publishRes = await ctx.post(`${url}/publish`);
      expect(publishRes.status()).toBe(200);
      const publishBody = (await publishRes.json()) as {
        result: string;
        sha?: string;
      };
      expect(publishBody.result).toBe("merged");
      expect(publishBody.sha).toMatch(/^[0-9a-f]{40}$/);

      const inspected = await inspectStubRepo(ctx, owner, repo);
      expect(inspected.branches["main"]?.headSha).toBe(publishBody.sha);
      expect(inspected.branches["main"]?.files[".deco/blocks/Promo.json"]).toBe(
        blockFileContent(promo),
      );

      // Publishing again with nothing new: up-to-date, no merge commit.
      const again = await ctx.post(`${url}/publish`);
      expect(again.status()).toBe(200);
      expect(await again.json()).toEqual({ result: "up-to-date" });
    } finally {
      await ctx.dispose();
    }
  });

  test("publish resolves a conflict branch-wins instead of refusing", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const repo = "site";

      await seedStubRepo(ctx, {
        owner,
        repo,
        defaultBranch: "main",
        mergeMode: "conflict",
        branches: {
          main: { files: { ".deco/blocks/Hero.json": '{"title":"seed"}' } },
          draft: { files: { ".deco/blocks/Hero.json": '{"title":"seed"}' } },
        },
      });
      const project = await createFastPreviewProject(ctx, org, { owner, repo });

      // Both sides move the SAME block, so the publish merge genuinely
      // conflicts and the route has to sync the branch before it can land.
      const writeBlock = async (branch: string, title: string) => {
        const res = await ctx.patch(decofileUrl(project, branch), {
          data: { set: { Hero: { title } } },
          headers: { "Content-Type": "application/json" },
        });
        expect(res.ok()).toBe(true);
      };
      await writeBlock("draft", "editor");
      await commitStubFiles(ctx, owner, repo, "main", {
        ".deco/blocks/Hero.json": blockFileContent({ title: "live" }),
      });

      const publishRes = await ctx.post(
        `${decofileUrl(project, "draft")}/publish`,
      );
      expect(publishRes.status()).toBe(200);
      expect((await publishRes.json()).result).toBe("merged");

      // The editor's block is what went live.
      const admin = await inspectStubRepo(ctx, owner, repo);
      const live = admin.branches["main"]?.files ?? {};
      expect(JSON.parse(live[".deco/blocks/Hero.json"] as string)).toEqual({
        title: "editor",
      });
    } finally {
      await ctx.dispose();
    }
  });

  test("a sandboxMap cell does not change a stamped session's runtime", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    const db = await connectDevDb();
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const project = await createFastPreviewProject(ctx, org, {
        owner,
        repo: "site",
      });

      // Coding sessions share the CMS branch; the thread's stamp decides.
      const cmsThread = await callSelfMcpTool<{
        item: { id: string; branch: string | null };
      }>(ctx, org, "COLLECTION_THREADS_CREATE", {
        data: { virtual_mcp_id: project.vmcpId, title: "cms session" },
      });
      const branch = cmsThread.item.branch as string;
      expect(branch).toBeTruthy();

      const coding = await callSelfMcpTool<{
        item: {
          id: string;
          branch: string | null;
          metadata?: { runtime?: string };
        };
      }>(ctx, org, "COLLECTION_THREADS_CREATE", {
        data: {
          virtual_mcp_id: project.vmcpId,
          title: "coding session",
          branch,
          runtime: "sandbox",
        },
      });
      expect(coding.item.branch).toBe(branch);
      expect(coding.item.metadata?.runtime).toBe("sandbox");

      await seedStubRepo(ctx, {
        owner,
        repo: "site",
        defaultBranch: "main",
        branches: {
          main: { files: { ".deco/blocks/Hero.json": '{"n":1}\n' } },
          [branch]: { files: { ".deco/blocks/Hero.json": '{"n":1}\n' } },
        },
      });

      const statusUrl = (threadId?: string) =>
        `/api/${org}/sandbox/${project.vmcpId}/${branch}/git/status` +
        (threadId ? `?thread=${threadId}` : "");

      // The CMS session answers from GitHub.
      const before = await ctx.get(statusUrl(cmsThread.item.id));
      expect(before.status()).toBe(200);
      expect(
        ((await before.json()) as { headSha?: string }).headSha,
      ).toBeTruthy();

      // The coding session on the SAME branch takes the daemon path (which
      // errors here: no runner in e2e), so one URL answers two ways.
      const codingRes = await ctx.get(statusUrl(coding.item.id));
      expect(codingRes.status()).toBeGreaterThanOrEqual(400);
      expect(
        ((await codingRes.json().catch(() => ({}))) as { headSha?: string })
          .headSha,
      ).toBeUndefined();

      // Record a DEAD sandbox for (user, branch) — the shape a July
      // `local-api` leftover has, and what used to hijack the whole branch.
      const sandboxMap = {
        [user.userId]: {
          [branch]: {
            "agent-sandbox": {
              sandboxHandle: "vm_e2e",
              previewUrl: null,
              createdAt: 1000,
            },
          },
        },
      };
      const seeded = await db.query(
        `UPDATE connections
            SET metadata = jsonb_set(
              COALESCE(metadata::jsonb, '{}'::jsonb),
              '{sandboxMap}', $1::jsonb, true
            )::text
          WHERE id = $2 AND created_by = $3`,
        [JSON.stringify(sandboxMap), project.vmcpId, user.userId],
      );
      expect(seeded.rowCount).toBe(1);

      // The stamp still decides: the CMS session keeps its GitHub answer, and
      // never the 410 the dead cell used to produce.
      const after = await ctx.get(statusUrl(cmsThread.item.id));
      expect(after.status()).toBe(200);
      expect(
        ((await after.json()) as { headSha?: string }).headSha,
      ).toBeTruthy();

      // And a thread-less request resolves by LIVENESS: the cell is a corpse,
      // so it falls back to the sandbox-less answer rather than the daemon.
      const threadless = await ctx.get(statusUrl());
      expect(threadless.status()).toBe(200);
      expect(
        ((await threadless.json()) as { headSha?: string }).headSha,
      ).toBeTruthy();
    } finally {
      await db.end();
      await ctx.dispose();
    }
  });
  test("SANDBOX_START refuses a cms session but still serves a legacy thread", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const org = user.orgSlug;
      const owner = uniqueOwner();
      const project = await createFastPreviewProject(ctx, org, {
        owner,
        repo: "site",
      });

      const cms = await callSelfMcpTool<{
        item: {
          id: string;
          branch: string | null;
          metadata?: { runtime?: string };
        };
      }>(ctx, org, "COLLECTION_THREADS_CREATE", {
        data: { virtual_mcp_id: project.vmcpId, title: "cms session" },
      });
      // The project defaults to CMS, so creation stamped it without being asked.
      expect(cms.item.metadata?.runtime).toBe("cms");

      const refused = await callSelfMcpTool<unknown>(
        ctx,
        org,
        "SANDBOX_START",
        {
          virtualMcpId: project.vmcpId,
          branch: cms.item.branch as string,
          threadId: cms.item.id,
        },
      ).catch((error: unknown) => error);
      expect(String(refused)).toMatch(/CMS session/i);
    } finally {
      await ctx.dispose();
    }
  });

  test("GET /meta caches large schemas by commit and refreshes after branch changes", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    const outsider = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      await signUpViaApi(outsider);
      const owner = uniqueOwner();
      const project = await createFastPreviewProject(ctx, user.orgSlug, {
        owner,
        repo: "site",
      });
      const meta = { schema: { description: "x".repeat(1024 * 1024) } };
      const bytes = `${JSON.stringify(meta)}\n`;
      await seedStubRepo(ctx, {
        owner,
        repo: "site",
        branches: { main: { files: { ".deco/meta.gen.json": bytes } } },
      });
      const url = `${decofileUrl(project, "main")}/meta`;
      const firstReads = await Promise.all(
        Array.from({ length: 4 }, () => ctx.get(url)),
      );
      for (const first of firstReads) {
        expect(first.status()).toBe(200);
        expect(await first.text()).toBe(bytes);
      }
      const cold = await inspectStubRepo(ctx, owner, "site");
      expect(cold.contentsReads).toBe(1);
      expect(cold.blobReads).toBe(1);

      const warm = await ctx.get(url);
      expect(warm.status()).toBe(200);
      expect(await warm.text()).toBe(bytes);
      const cached = await inspectStubRepo(ctx, owner, "site");
      expect(cached.contentsReads).toBe(cold.contentsReads);
      expect(cached.blobReads).toBe(cold.blobReads);
      // The tag as a browser holds it once the edge compressed the response.
      const kept = { "if-none-match": `W/${warm.headers()["etag"]}` };
      expect((await ctx.get(url, { headers: kept })).status()).toBe(304);
      expect((await outsider.get(url, { headers: kept })).status()).toBe(403);

      const updated = '{"schema":{"updated":true}}\n';
      await commitStubFiles(ctx, owner, "site", "main", {
        ".deco/meta.gen.json": updated,
      });
      const changed = await ctx.get(url, { headers: kept });
      expect(changed.status()).toBe(200);
      expect(await changed.text()).toBe(updated);
      const refreshed = await inspectStubRepo(ctx, owner, "site");
      expect(refreshed.contentsReads).toBe(cold.contentsReads + 1);
    } finally {
      await outsider.dispose();
      await ctx.dispose();
    }
  });

  test("GET /meta serves the branch's committed meta.gen.json, the default's before the branch exists, 404 when absent", async ({
    playwright,
  }) => {
    const ctx = await newApiContext(playwright);
    try {
      const user = await signUpViaApi(ctx);
      const owner = uniqueOwner();
      const project = await createFastPreviewProject(ctx, user.orgSlug, {
        owner,
        repo: "site",
      });
      const meta = { schema: { root: "site/mod.ts" } };
      await seedStubRepo(ctx, {
        owner,
        repo: "site",
        defaultBranch: "main",
        branches: {
          // Default branch commits the artifact; a feature branch does not.
          main: {
            files: { ".deco/meta.gen.json": `${JSON.stringify(meta)}\n` },
          },
          feature: { files: { ".deco/blocks/Hero.json": '{"n":1}\n' } },
        },
      });

      const metaUrl = (branch: string) =>
        `/api/${project.org}/decofile/${project.vmcpId}/${branch}/meta`;

      // Branch that commits it: served straight back, parsed as JSON.
      const onMain = await ctx.get(metaUrl("main"));
      expect(onMain.status()).toBe(200);
      expect(onMain.headers()["content-type"]).toContain("application/json");
      expect(await onMain.json()).toEqual(meta);

      // A branch without it answers at once: the client reads the deployed one.
      const before = await inspectStubRepo(ctx, owner, "site");
      expect((await ctx.get(metaUrl("feature"))).status()).toBe(404);
      const after = await inspectStubRepo(ctx, owner, "site");
      expect(after.contentsReads).toBe(before.contentsReads + 1);

      const unmaterialized = await ctx.get(metaUrl("not-created-yet"));
      expect(unmaterialized.status()).toBe(200);
      expect(await unmaterialized.json()).toEqual(meta);

      // The default branch doesn't commit it either.
      const bare = uniqueOwner();
      const bareProject = await createFastPreviewProject(ctx, user.orgSlug, {
        owner: bare,
        repo: "site",
      });
      await seedStubRepo(ctx, {
        owner: bare,
        repo: "site",
        defaultBranch: "main",
        branches: {
          main: { files: { ".deco/blocks/Hero.json": '{"n":1}\n' } },
        },
      });
      const missing = await ctx.get(
        `/api/${bareProject.org}/decofile/${bareProject.vmcpId}/main/meta`,
      );
      expect(missing.status()).toBe(404);
    } finally {
      await ctx.dispose();
    }
  });
});
