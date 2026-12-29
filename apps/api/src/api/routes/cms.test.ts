/**
 * Route tests of the hosted CMS API (`cms.ts`): today's gates in order,
 * `via` from the auth method, draft names with `/`, and schema push, which
 * only a project with the "Blocks v8 site" switch on takes and which never
 * writes the switch. Buckets and the drafts table are in memory.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { clearRevisionCache } from "@/hosted/cms-release";
import { clearSchemaCache } from "@/hosted/cms-storage";
import { seedRelease } from "@/hosted/cms-test-helpers";
import {
  DeliveryUnavailableError,
  deliveryKeys,
} from "@/hosted/delivery-store";
import { newRevisionId } from "@/hosted/revision-id";
import { SCHEMA_TEXT } from "@/hosted/hosted-test-helpers";
import { getSettings, setGlobalSettings } from "@/settings";
import type { Hono, MiddlewareHandler } from "hono";
import type { Env } from "../hono-env";
import { cmsTestApp } from "./cms-test-app";
import { createOrgScopedApi } from "./org-scoped";

beforeEach(() => {
  clearRevisionCache();
  clearSchemaCache();
});

describe("gates, in today's order", () => {
  it("401 for no caller, before the plan gate", async () => {
    const t = cmsTestApp({ hasCms: false });
    t.as({ userId: null });
    expect((await t.call("GET", "acme/drafts")).status).toBe(401);
  });

  it("403 feature_not_in_plan without the cms plan", async () => {
    const t = cmsTestApp({ hasCms: false });
    const res = await t.call("GET", "acme/drafts");
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: "This organization's plan does not include the CMS",
      code: "feature_not_in_plan",
    });
  });

  it("404 site_not_found, the same answer, for an unknown site and one of an org the caller isn't in", async () => {
    const t = cmsTestApp({ sites: { acme: "org_1", other: "org_2" } });
    const other = await t.call("GET", "other/drafts");
    const none = await t.call("GET", "nope/drafts");
    expect(other.status).toBe(404);
    expect(none.status).toBe(404);
    expect(other.body).toEqual({
      error: "Site not found",
      code: "site_not_found",
    });
    expect(none.body).toEqual(other.body);
    // Not even the plan gate tells them apart.
    const noPlan = cmsTestApp({ hasCms: false, sites: { other: "org_2" } });
    expect((await noPlan.call("GET", "other/drafts")).body).toEqual(other.body);
  });

  it("the path names no org: the site's org is resolved from org_sites", async () => {
    const t = cmsTestApp({ sites: { acme: "org_1", other: "org_2" } });
    t.as({ userId: "usr_ana", method: "session", orgs: ["org_2"] });
    expect((await t.call("GET", "other/drafts")).status).toBe(200);
    expect((await t.call("GET", "acme/drafts")).status).toBe(404);
  });

  it("403 org_blocked for a blocked org's writes; its reads still answer", async () => {
    const t = cmsTestApp({ blocked: ["org_1"] });
    expect((await t.call("GET", "acme/drafts")).status).toBe(200);
    const res = await t.call("POST", "acme/drafts", { name: "x" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("org_blocked");
  });

  it("reads the plan and the org block together, not one after the other", async () => {
    const log: string[] = [];
    const t = cmsTestApp({ gateLog: (e) => log.push(e) });
    expect((await t.call("POST", "acme/drafts", { name: "x" })).status).toBe(
      200,
    );
    expect(log.indexOf("start:blocked")).toBeLessThan(log.indexOf("end:plan"));
  });

  it("a refusal before the plan gate leaves its read unawaited without an unhandled rejection", async () => {
    const t = cmsTestApp({ hasCms: false });
    t.as({ userId: "usr_ana", method: "session", orgs: ["org_2"] });
    expect((await t.call("POST", "acme/drafts", { name: "x" })).status).toBe(
      404,
    );
  });

  describe("403 project_not_allowed for a caller scoped to other projects", () => {
    const sites = { acme: "org_1", beta: "org_1" };
    const siteProjects = { acme: "p1", beta: "p2" };

    it("a credential scoped to its own project reaches that project's site only", async () => {
      const t = cmsTestApp({ sites, siteProjects });
      t.as({
        userId: "usr_ana",
        method: "studioJwt",
        role: "editor",
        permissions: { projects: ["p1"] },
      });
      expect((await t.call("GET", "acme/drafts")).status).toBe(200);
      const other = await t.call("GET", "beta/drafts");
      expect(other.status).toBe(403);
      expect(other.body).toEqual({
        error: "This site's project is outside your access",
        code: "project_not_allowed",
      });
      // Writes are refused the same way, before anything is stored.
      const write = await t.call("PUT", "beta/schema", undefined, SCHEMA_TEXT);
      expect(write.status).toBe(403);
      expect(t.delivery.objects.has("sites/beta/schema.json")).toBe(false);
    });

    it("a member of a role scoped to other projects is refused (session)", async () => {
      const t = cmsTestApp({ sites, siteProjects });
      t.as({
        userId: "usr_ana",
        method: "session",
        role: "editor",
        permissions: { projects: ["*", "!p2"] },
      });
      expect((await t.call("GET", "acme/drafts")).status).toBe(200);
      expect((await t.call("GET", "beta/drafts")).status).toBe(403);
    });

    it("an org-wide credential reaches every project's site", async () => {
      const t = cmsTestApp({ sites, siteProjects });
      t.as({
        userId: "usr_ana",
        method: "studioJwt",
        role: "editor",
        permissions: { "*": ["*"] },
      });
      expect((await t.call("GET", "acme/drafts")).status).toBe(200);
      expect((await t.call("GET", "beta/drafts")).status).toBe(200);
    });

    it("an API key is authorized by its own allowlist, not a project scope", async () => {
      const t = cmsTestApp({ sites, siteProjects });
      t.as({
        userId: "usr_ana",
        method: "apiKey",
        apiKey: true,
        role: "editor",
        permissions: { "*": ["*"] },
      });
      expect((await t.call("GET", "acme/drafts")).status).toBe(200);
      expect((await t.call("GET", "beta/drafts")).status).toBe(200);
    });

    it("a Studio session of an unscoped member or an admin is unaffected", async () => {
      const t = cmsTestApp({ sites, siteProjects });
      t.as({ userId: "usr_ana", method: "session", role: "user" });
      expect((await t.call("GET", "beta/drafts")).status).toBe(200);
      t.as({
        userId: "usr_ana",
        method: "session",
        role: "admin",
        permissions: { projects: ["p1"] },
      });
      expect((await t.call("GET", "beta/drafts")).status).toBe(200);
    });

    it("the scope check comes after the site check (no existence leak)", async () => {
      const t = cmsTestApp({
        sites: { ...sites, other: "org_2" },
        siteProjects: { ...siteProjects, other: "p9" },
      });
      t.as({
        userId: "usr_ana",
        method: "session",
        role: "editor",
        permissions: { projects: ["p1"] },
      });
      expect((await t.call("GET", "other/drafts")).status).toBe(404);
      expect((await t.call("GET", "nope/drafts")).status).toBe(404);
    });
  });

  it("503 when the delivery bucket isn't configured, after the site check", async () => {
    const t = cmsTestApp({ configured: false });
    expect((await t.call("GET", "nope/drafts")).status).toBe(404);
    const res = await t.call("GET", "acme/drafts");
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("hosted_delivery_unconfigured");
  });
});

describe("drafts", () => {
  it("creates idempotently, records via from the auth method, and resolves names with /", async () => {
    const t = cmsTestApp();
    t.as({ userId: "usr_ana", method: "mcpOAuth" });
    const created = await t.call("POST", "acme/drafts", {
      name: "threads/t-1",
      via: "studio",
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      name: "threads/t-1",
      createdBy: "usr_ana",
      via: "cli",
      created: true,
    });
    // The draft index's key, at the draft token (22 base64url characters).
    expect(created.body.pointer).toMatch(
      new RegExp(
        `^delivery\\.decocms\\.com/sites/acme/drafts/${created.body.slug}/index\\.json@[A-Za-z0-9_-]{22}$`,
      ),
    );
    expect(created.body.previewUrl).toBe(
      `https://preview.acme.com/?__draft=${encodeURIComponent(created.body.pointer)}`,
    );
    t.as({ userId: "usr_bob", method: "apiKey" });
    const again = await t.call("POST", "acme/drafts", { name: "threads/t-1" });
    expect(again.body).toMatchObject({
      slug: created.body.slug,
      created: false,
      via: "cli",
    });
    const resolved = await t.call(
      "GET",
      `acme/drafts/${encodeURIComponent("threads/t-1")}`,
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body.slug).toBe(created.body.slug);
    const list = await t.call("GET", "acme/drafts");
    expect(list.body.drafts.map((d: { name: string }) => d.name)).toEqual([
      "threads/t-1",
    ]);
  });

  it.each([
    [{ method: "session" as const }, "studio"],
    [{ method: "mcpOAuth" as const }, "cli"],
    [{ method: "apiKey" as const }, "token"],
    [{ method: "apiKey" as const, onBehalfOf: true }, "studio-agent"],
    [{ method: "studioJwt" as const }, "studio-agent"],
  ])("via for %j is %s", async (auth, via) => {
    const t = cmsTestApp();
    t.as({ userId: "u", ...auth });
    expect((await t.call("POST", "acme/drafts", { name: "d" })).body.via).toBe(
      via,
    );
  });

  it("refuses a bad name, and answers 404 for a draft that doesn't exist", async () => {
    const t = cmsTestApp();
    expect(
      (await t.call("POST", "acme/drafts", { name: "../x" })).body.code,
    ).toBe("invalid_draft_name");
    expect((await t.call("GET", "acme/drafts/missing")).body.code).toBe(
      "draft_not_found",
    );
    expect((await t.rpc("acme", "missing", "blocks.list")).status).toBe(404);
    expect(
      (await t.call("POST", "acme/drafts/missing/publish", {})).status,
    ).toBe(404);
    expect((await t.call("DELETE", "acme/drafts/missing")).status).toBe(404);
  });

  it("refuses a save without a precondition for every block it touches", async () => {
    const t = cmsTestApp();
    await t.call("POST", "acme/drafts", { name: "d" });
    const res = await t.rpc("acme", "d", "blocks.apply", { set: { a: {} } });
    expect(res.body.error.code).toBe(-32602);
  });
});

describe("rpc: cms.index and cms.blocks", () => {
  it("answers Studio's methods with the protocol's, in one batch, in order", async () => {
    const t = cmsTestApp();
    await t.call("POST", "acme/drafts", { name: "d" });
    const saved = await t.rpc("acme", "d", "blocks.apply", {
      set: { home: { __resolveType: "website/pages/Page.tsx", path: "/" } },
      ifMatch: { home: null },
    });
    expect(saved.body.error).toBeUndefined();
    const res = await t.call("POST", "acme/drafts/d/rpc", [
      { jsonrpc: "2.0", id: 1, method: "cms.index", params: {} },
      { jsonrpc: "2.0", id: 2, method: "schema.get", params: {} },
      { jsonrpc: "2.0", id: 3, method: "changes.list", params: {} },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "cms.blocks",
        params: { names: ["home", "x"] },
      },
    ]);
    expect(res.status).toBe(200);
    expect(res.body.map((a: { id: number }) => a.id)).toEqual([1, 2, 3, 4]);
    expect(res.body[0].result.entries.home.meta).toEqual({
      type: "website/pages/Page.tsx",
      path: "/",
    });
    expect(res.body[0].result.draft.home.editor.userId).toBeDefined();
    expect(Object.keys(res.body[2].result.changes)).toEqual(["home"]);
    expect(res.body[3].result).toMatchObject({
      blocks: { home: { __resolveType: "website/pages/Page.tsx", path: "/" } },
      missing: ["x"],
    });
    const again = await t.rpc("acme", "d", "cms.index", {
      ifNoneMatch: res.body[0].result.revision,
    });
    expect(again.body.result).toEqual({
      notModified: true,
      revision: res.body[0].result.revision,
    });
    // The draft resource's pointer carries the same token.
    const draft = await t.call("GET", "acme/drafts/d");
    expect(draft.body.pointer.endsWith(`@${res.body[0].result.revision}`)).toBe(
      true,
    );
  });
});

describe("rpc: cms.draft", () => {
  it("answers the draft resource after the batch's save, as GET drafts/:name does", async () => {
    const t = cmsTestApp();
    await t.call("POST", "acme/drafts", { name: "d" });
    const before = await t.call("GET", "acme/drafts/d");
    const res = await t.call("POST", "acme/drafts/d/rpc", [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "blocks.apply",
        params: {
          set: { home: { __resolveType: "website/pages/Page.tsx", path: "/" } },
          ifMatch: { home: null },
        },
      },
      { jsonrpc: "2.0", id: 2, method: "changes.list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "cms.draft", params: {} },
    ]);
    expect(res.status).toBe(200);
    expect(res.body[0].error).toBeUndefined();
    expect(Object.keys(res.body[1].result.changes)).toEqual(["home"]);
    const after = await t.call("GET", "acme/drafts/d");
    expect(res.body[2].result).toEqual(after.body);
    expect(res.body[2].result.pointer).not.toBe(before.body.pointer);
  });

  it("refuses params it doesn't know", async () => {
    const t = cmsTestApp();
    await t.call("POST", "acme/drafts", { name: "d" });
    const res = await t.rpc("acme", "d", "cms.draft", { x: 1 });
    expect(res.body.error.code).toBe(-32602);
  });
});

describe("schema push", () => {
  it("writes schema.json on a Blocks v8 site, and never the switch", async () => {
    const t = cmsTestApp();
    const res = await t.call("PUT", "acme/schema", undefined, SCHEMA_TEXT);
    expect(res.status).toBe(200);
    // In the delivery bucket, next to the site's releases.
    const stored = t.delivery.objects.get("sites/acme/schema.json");
    expect(stored?.text).toBe(SCHEMA_TEXT);
    expect(stored?.cacheControl).toBe("no-cache, max-age=0, must-revalidate");
    expect(res.body).toEqual({
      etag: stored?.etag.replaceAll('"', ""),
      blocksMajor: 8,
    });
    expect(t.patches).toEqual([]);
    // The editor's forms read it back through the protocol.
    await t.call("POST", "acme/drafts", { name: "d" });
    const schema = await t.rpc("acme", "d", "schema.get");
    expect(schema.body.result.schema).toEqual(JSON.parse(SCHEMA_TEXT));
  });

  it("a v7 schema on a Blocks v8 site is stored, and the switch stays on", async () => {
    const t = cmsTestApp();
    const v7 = JSON.stringify({ definitions: {}, root: {} });
    const res = await t.call("PUT", "acme/schema", undefined, v7);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ blocksMajor: null });
    expect(t.patches).toEqual([]);
  });

  it("is refused while the project's Blocks v8 site switch is off", async () => {
    const t = cmsTestApp({ blocksV8: false });
    const res = await t.call("PUT", "acme/schema", undefined, SCHEMA_TEXT);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("not_blocks_v8_site");
    expect(res.body.error).toContain('"Blocks v8 site"');
    // Nothing is stored, and the switch is not turned on.
    expect(t.delivery.objects.has("sites/acme/schema.json")).toBe(false);
    expect(t.patches).toEqual([]);
  });

  it("is refused for a site no project is linked to", async () => {
    const t = cmsTestApp({ siteProjects: {} });
    const res = await t.call("PUT", "acme/schema", undefined, SCHEMA_TEXT);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("not_blocks_v8_site");
  });

  it("refuses a body that isn't a JSON object", async () => {
    const t = cmsTestApp();
    expect(
      (await t.call("PUT", "acme/schema", undefined, "[1]")).body.code,
    ).toBe("invalid_body");
    expect((await t.call("PUT", "acme/schema", undefined, "nope")).status).toBe(
      400,
    );
  });
});

describe("codes for the other failures (§4.3)", () => {
  it("500 malformed for a delivery object this Studio didn't write", async () => {
    const t = cmsTestApp();
    const [r1, r2] = [1, 2].map((n) =>
      newRevisionId(Date.parse("2026-11-01T00:00:00.000Z") + n),
    ) as [string, string];
    for (const id of [r1, r2])
      await seedRelease(t.delivery.store, "acme", id, { a: { id } });
    // An index the valid latest.json's history names: real corruption.
    t.delivery.objects.set(deliveryKeys.revisionIndex("acme", r1), {
      text: "{not json",
      etag: '"x"',
      cacheControl: "",
    });
    const res = await t.call("POST", `acme/releases/${r1}/rollback`, {});
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: `sites/acme/revisions/${r1}/index.json is malformed`,
      code: "malformed",
    });
  });

  it("503 hosted_delivery_unconfigured when site tokens aren't configured", async () => {
    const t = cmsTestApp();
    for (const method of ["GET", "POST"]) {
      const res = await t.call(method, "acme/site-tokens");
      expect(res.status).toBe(503);
      expect(res.body.code).toBe("hosted_delivery_unconfigured");
    }
  });
});

describe("a malformed latest.json is no release yet", () => {
  /** latest.json from before content-addressed revisions (a 40-hex SHA). */
  function malformed(t: ReturnType<typeof cmsTestApp>) {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    t.delivery.objects.set(`sites/acme/revisions/${sha}.json`, {
      text: '{"home":{}}',
      etag: '"sha"',
      cacheControl: "",
    });
    t.delivery.objects.set(deliveryKeys.latest("acme"), {
      text: JSON.stringify({ revision: sha, sequence: 3, blocks: {} }),
      etag: '"old"',
      cacheControl: "",
    });
  }

  /** A save, then cms.index and the draft's pointer token. */
  async function saveAndRead(t: ReturnType<typeof cmsTestApp>) {
    await t.call("POST", "acme/drafts", { name: "d" });
    const saved = await t.rpc("acme", "d", "blocks.apply", {
      set: { home: { __resolveType: "website/pages/Page.tsx", path: "/" } },
      ifMatch: { home: null },
    });
    expect(saved.body.error).toBeUndefined();
    const index = await t.rpc("acme", "d", "cms.index", {});
    const draft = await t.call("GET", "acme/drafts/d");
    return { index: index.body.result, pointer: draft.body.pointer };
  }

  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("drafts, saves, the index and the token answer as on a fresh site", async () => {
    const t = cmsTestApp();
    malformed(t);
    const fresh = cmsTestApp();
    const over = await saveAndRead(t);
    const clean = await saveAndRead(fresh);
    expect(Object.keys(over.index.entries)).toEqual(["home"]);
    expect(over.index.revision).toBe(clean.index.revision);
    expect(over.pointer.endsWith(`@${over.index.revision}`)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "cms: latest.json is malformed; read as no release yet",
      expect.objectContaining({ site: "acme", why: "revision is not an id" }),
    );
  });

  it("releases list none; a publish replaces it as the site's first release", async () => {
    const t = cmsTestApp();
    malformed(t);
    const before = await t.call("GET", "acme/releases");
    expect(before.status).toBe(200);
    expect(before.body).toEqual({
      live: null,
      revisions: [],
      nextCursor: null,
    });
    await saveAndRead(t);
    const published = await t.call("POST", "acme/drafts/d/publish", {});
    expect(published.status).toBe(200);
    expect(published.body).toMatchObject({
      result: "published",
      previous: null,
    });
    const after = await t.call("GET", "acme/releases");
    expect(after.body.live).toBe(published.body.revision);
    expect(after.body.revisions).toEqual([
      expect.objectContaining({
        id: published.body.revision,
        status: "current",
      }),
    ]);
    const latest = JSON.parse(
      t.delivery.objects.get(deliveryKeys.latest("acme"))!.text,
    );
    // Past the malformed object's own sequence (3).
    expect(latest).toMatchObject({
      revision: published.body.revision,
      sequence: 4,
    });
  });
  it("a rollback replaces it: the target is live, recorded as made current", async () => {
    const t = cmsTestApp();
    const target = newRevisionId(Date.parse("2026-11-01T00:00:00.000Z"));
    await seedRelease(
      t.delivery.store,
      "acme",
      target,
      { a: { id: "a" } },
      { message: "Summer sale" },
    );
    malformed(t);
    const res = await t.call("POST", `acme/releases/${target}/rollback`, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: "published", previous: null });
    const id = res.body.revision as string;
    const latest = JSON.parse(
      t.delivery.objects.get(deliveryKeys.latest("acme"))!.text,
    );
    // Past both the target's sequence (1) and the malformed object's (3).
    expect(latest).toMatchObject({ revision: id, sequence: 4 });
    const after = await t.call("GET", "acme/releases");
    expect(after.body.live).toBe(id);
    expect(after.body.revisions[0]).toMatchObject({
      id,
      status: "current",
      meta: expect.objectContaining({
        reapplyOf: target,
        previous: null,
        message: "Made current: Summer sale",
      }),
    });
  });

  it("a rollback over it to a malformed target index is still 500 malformed", async () => {
    const t = cmsTestApp();
    const target = newRevisionId(Date.parse("2026-11-01T00:00:00.000Z"));
    await seedRelease(t.delivery.store, "acme", target, { a: { id: "a" } });
    malformed(t);
    t.delivery.objects.set(deliveryKeys.revisionIndex("acme", target), {
      text: "{not json",
      etag: '"x"',
      cacheControl: "",
    });
    const res = await t.call("POST", `acme/releases/${target}/rollback`, {});
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: `sites/acme/revisions/${target}/index.json is malformed`,
      code: "malformed",
    });
  });
});

describe("releases and rollback", () => {
  it("refuses a malformed revision id or cursor", async () => {
    const t = cmsTestApp();
    expect(
      (await t.call("POST", "acme/releases/abc/rollback", {})).body.code,
    ).toBe("revision_not_found");
    expect((await t.call("GET", "acme/releases?cursor=zzz")).status).toBe(400);
  });

  it("an unparseable meta.json is a broken row; a rollback to it is 500 malformed, past it works", async () => {
    const t = cmsTestApp();
    const [r1, r2, r3] = [1, 2, 3].map((n) =>
      newRevisionId(Date.parse("2026-11-01T00:00:00.000Z") + n),
    ) as [string, string, string];
    for (const id of [r1, r2, r3])
      await seedRelease(t.delivery.store, "acme", id, { a: { id } });
    t.delivery.objects.set(deliveryKeys.revisionMeta("acme", r2), {
      text: "{nope",
      etag: '"x"',
      cacheControl: "",
    });
    const res = await t.call("GET", "acme/releases");
    expect(res.status).toBe(200);
    expect(res.body.revisions).toEqual([
      expect.objectContaining({ id: r3, status: "current" }),
      { id: r2, status: "unreadable" },
      expect.objectContaining({ id: r1, status: "listed" }),
    ]);
    const broken = await t.call("POST", `acme/releases/${r2}/rollback`, {});
    expect(broken.status).toBe(500);
    expect(broken.body.code).toBe("malformed");
    const rolled = await t.call("POST", `acme/releases/${r1}/rollback`, {});
    expect(rolled.status).toBe(200);
    expect(rolled.body).toMatchObject({ result: "published", previous: r3 });
  });

  it("409 not_published for a rollback before the site's first publish", async () => {
    const t = cmsTestApp();
    const r1 = newRevisionId(Date.parse("2026-11-01T00:00:00.000Z"));
    await seedRelease(t.delivery.store, "acme", r1, { a: {} });
    t.delivery.objects.delete(deliveryKeys.latest("acme"));
    const res = await t.call("POST", `acme/releases/${r1}/rollback`, {});
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "The site has no published release yet; publish a draft first",
      code: "not_published",
    });
    expect(t.delivery.objects.has(deliveryKeys.latest("acme"))).toBe(false);
  });

  it("a meta.json GET failing (R2 5xx) is 503 unavailable, not a broken row", async () => {
    const t = cmsTestApp();
    const r1 = newRevisionId(Date.parse("2026-11-01T00:00:00.000Z"));
    await seedRelease(t.delivery.store, "acme", r1, { a: {} });
    const key = deliveryKeys.revisionMeta("acme", r1);
    const get = t.delivery.store.get.bind(t.delivery.store);
    t.delivery.store.get = (async (k: string, options?: unknown) => {
      if (k === key) throw new DeliveryUnavailableError(k, new Error("503"));
      return (get as (k: string, o?: unknown) => ReturnType<typeof get>)(
        k,
        options,
      );
    }) as typeof t.delivery.store.get;
    const res = await t.call("GET", "acme/releases");
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("unavailable");
  });
});

const passThrough: MiddlewareHandler<Env> = (_c, next) => next();

/**
 * `/api/:org` mounted after `/api/cms`, as app.ts mounts them. Its `*`
 * middleware matches every CMS path too, so a CMS gate that read the
 * permission off the last matched route pattern got `/api/:org/*` there
 * (and with it CMS_WRITE for publish, rollback and site-token issuance).
 */
function mountOrgScopedApi(app: Hono<Env>) {
  app.route(
    "/api/:org",
    createOrgScopedApi({
      mcpAuth: passThrough,
      oauthProxyHandler: passThrough,
      watchHandler: passThrough,
      betterAuthProtectedResourceHandler: passThrough,
      mountDevAssets: false,
      getNatsConnection: () => null,
    } as unknown as Parameters<typeof createOrgScopedApi>[0]),
  );
}

const MOUNTS: Array<[string, ((app: Hono<Env>) => void) | undefined]> = [
  ["CMS routes alone", undefined],
  ["mounted before /api/:org, as in app.ts", mountOrgScopedApi],
];
describe.each(MOUNTS)(
  "permissions: an API key is bounded by its own allowlist (%s)",
  (_, mountAfter) => {
    const mounted = () => cmsTestApp({ mountAfter });
    const key = (permissions: Record<string, string[]>) => ({
      userId: "usr_ana",
      method: "apiKey" as const,
      apiKey: true,
      // The key's owner is an admin: the role must not widen the key.
      role: "admin",
      permissions,
    });
    const rollback = () =>
      `acme/releases/${newRevisionId(Date.now())}/rollback`;

    it("a key without CMS permissions gets 403 on every route and changes nothing", async () => {
      for (const permissions of [
        { self: ["ORGANIZATION_GET"] },
        // An org-fs key, as a sandbox mount carries.
        { self: ["ORG_FS_READ", "ORG_FS_WRITE"] },
        // An automation webhook token.
        { "webhook:trg_1": ["FIRE"] },
        {},
      ] as Array<Record<string, string[]>>) {
        const t = mounted();
        t.as(key(permissions));
        const requests: Array<[string, string, string?]> = [
          ["GET", "acme/drafts"],
          ["POST", "acme/drafts"],
          ["GET", "acme/drafts/main"],
          ["DELETE", "acme/drafts/main"],
          ["POST", "acme/drafts/main/rpc"],
          ["POST", "acme/drafts/main/publish"],
          ["GET", "acme/releases"],
          ["POST", rollback()],
          ["PUT", "acme/schema", SCHEMA_TEXT],
          ["GET", "acme/site-tokens"],
          ["POST", "acme/site-tokens"],
        ];
        for (const [method, path, raw] of requests) {
          const body =
            raw !== undefined || method === "GET"
              ? undefined
              : { name: "main" };
          const res = await t.call(method, path, body, raw);
          expect([method, path, res.status, res.body.code]).toEqual([
            method,
            path,
            403,
            "forbidden",
          ]);
        }
        expect(t.delivery.objects.size).toBe(0);
        expect(await t.table.list("acme")).toEqual([]);
      }
    });

    it("CMS_READ reads but doesn't write", async () => {
      const t = mounted();
      t.as(key({ self: ["CMS_READ"] }));
      expect((await t.call("GET", "acme/drafts")).status).toBe(200);
      expect((await t.call("GET", "acme/releases")).status).toBe(200);
      for (const path of [
        "acme/drafts",
        "acme/drafts/main/publish",
        rollback(),
        "acme/site-tokens",
      ]) {
        expect((await t.call("POST", path, { name: "main" })).status).toBe(403);
      }
    });

    it("CMS_WRITE edits drafts and pushes the schema, but can't publish, roll back or issue a site token", async () => {
      const t = mounted();
      t.as(key({ self: ["CMS_WRITE"] }));
      expect(
        (await t.call("POST", "acme/drafts", { name: "main" })).status,
      ).toBe(200);
      expect(
        (await t.call("PUT", "acme/schema", undefined, SCHEMA_TEXT)).status,
      ).toBe(200);
      for (const path of [
        "acme/drafts/main/publish",
        rollback(),
        "acme/site-tokens",
      ]) {
        const res = await t.call("POST", path, {});
        expect([path, res.status, res.body.code]).toEqual([
          path,
          403,
          "forbidden",
        ]);
      }
      expect(t.delivery.objects.has(deliveryKeys.latest("acme"))).toBe(false);
      // An encoded path still resolves to the issuing route.
      expect((await t.call("POST", "acme/site%2Dtokens")).status).toBe(403);
      // A draft named `site-tokens` or `publish` is a write, not issuance or a publish.
      expect(
        (await t.call("DELETE", "acme/drafts/site-tokens")).body.code,
      ).toBe("draft_not_found");
      expect((await t.call("DELETE", "acme/drafts/publish")).body.code).toBe(
        "draft_not_found",
      );
    });

    it("CMS_PUBLISH publishes and rolls back, and nothing else", async () => {
      const t = mounted();
      t.as(key({ self: ["CMS_PUBLISH"] }));
      // Past the gate, to the handlers' own answers.
      expect(
        (await t.call("POST", "acme/drafts/nope/publish", {})).body.code,
      ).toBe("draft_not_found");
      expect((await t.call("POST", rollback(), {})).body.code).toBe(
        "revision_not_found",
      );
      expect(
        (await t.call("POST", "acme/drafts", { name: "main" })).status,
      ).toBe(403);
      expect(
        (await t.call("PUT", "acme/schema", undefined, SCHEMA_TEXT)).status,
      ).toBe(403);
      expect((await t.call("POST", "acme/site-tokens")).status).toBe(403);
    });

    // The key a chat run carries: it saves drafts, and publishing stays a
    // decision someone grants (a permission request for CMS_PUBLISH).
    it("a chat run's key (CMS_READ + CMS_WRITE) edits a draft but can't publish it", async () => {
      const t = mounted();
      t.as(key({ self: ["CMS_READ", "CMS_WRITE"] }));
      expect(
        (await t.call("POST", "acme/drafts", { name: "main" })).status,
      ).toBe(200);
      expect((await t.call("GET", "acme/drafts/main")).status).toBe(200);
      expect((await t.call("GET", "acme/releases")).status).toBe(200);
      const publish = await t.call("POST", "acme/drafts/main/publish", {});
      expect([publish.status, publish.body.code]).toEqual([403, "forbidden"]);
      const back = await t.call("POST", rollback(), {});
      expect([back.status, back.body.code]).toEqual([403, "forbidden"]);
      expect(t.delivery.objects.has(deliveryKeys.latest("acme"))).toBe(false);
      expect((await t.call("GET", "acme/drafts/main")).status).toBe(200);
    });

    it("CMS_SITE_TOKEN_ISSUE issues tokens and nothing else", async () => {
      const t = mounted();
      t.as(key({ self: ["CMS_SITE_TOKEN_ISSUE"] }));
      // Past the gate: this Studio has no signing key configured.
      expect((await t.call("POST", "acme/site-tokens")).body.code).toBe(
        "hosted_delivery_unconfigured",
      );
      expect((await t.call("DELETE", "acme/drafts/site-tokens")).status).toBe(
        403,
      );
      expect(
        (await t.call("POST", "acme/drafts", { name: "main" })).status,
      ).toBe(403);
    });

    it("a full-access key keeps the whole API", async () => {
      const t = mounted();
      t.as(key({ "*": ["*"] }));
      expect(
        (await t.call("POST", "acme/drafts", { name: "main" })).status,
      ).toBe(200);
      expect((await t.call("POST", "acme/site-tokens")).body.code).toBe(
        "hosted_delivery_unconfigured",
      );
    });

    it("members keep the whole API, whatever their role", async () => {
      for (const role of ["user", "editor", "admin"]) {
        const t = mounted();
        t.as({
          userId: "usr_ana",
          method: "session",
          role,
          // A custom role that grants no tool at all.
          ...(role === "editor" ? { permissions: { projects: ["*"] } } : {}),
        });
        expect(
          (await t.call("POST", "acme/drafts", { name: "main" })).status,
        ).toBe(200);
        expect(
          (await t.call("POST", "acme/drafts/nope/publish", {})).body.code,
        ).toBe("draft_not_found");
        expect((await t.call("POST", rollback(), {})).body.code).toBe(
          "revision_not_found",
        );
        expect((await t.call("POST", "acme/site-tokens")).body.code).toBe(
          "hosted_delivery_unconfigured",
        );
      }
    });
  },
);

describe("POST /:site/key-pairs", () => {
  const original = getSettings();
  const signingKey = generateKeyPairSync("ed25519")
    .privateKey.export({ format: "der", type: "pkcs8" })
    .toString("base64");
  const enabled = {
    ...original,
    analyticsKeyPairsEnabled: true,
    siteTokenSigningKey: signingKey,
    decoSupabaseUrl: "https://deco.test",
    decoSupabaseServiceKey: "test",
  };
  let fetchSpy: ReturnType<typeof spyOn>;
  let decoSites: unknown[] = [];
  beforeEach(() => {
    decoSites = [];
    setGlobalSettings(enabled);
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json(decoSites)) as unknown as typeof fetch);
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    setGlobalSettings(original);
  });
  const nothingIssued = async (t: ReturnType<typeof cmsTestApp>) =>
    expect((await t.call("GET", "acme/site-tokens")).body.tokens).toEqual([]);
  const as = (t: ReturnType<typeof cmsTestApp>, role: string) =>
    t.as({ userId: "usr_ana", method: "mcpOAuth", role });

  it("gives an owner or admin both keys once; every member sees the pair", async () => {
    for (const role of ["owner", "admin"]) {
      const t = cmsTestApp();
      as(t, role);
      const issued = await t.call("POST", "acme/key-pairs");
      expect(issued.status).toBe(200);
      expect(issued.headers.get("cache-control")).toBe("no-store");
      const { privateKey, publicKey, record } = issued.body;
      as(t, "user");
      const listed = await t.call("GET", "acme/site-tokens");
      expect(listed.body.tokens).toEqual([record]);
      expect(record.publicKey).toBe(publicKey);
      expect(JSON.stringify(listed.body)).not.toContain(privateKey);
    }
  });

  it("refuses a plain member, though they may still issue a site token", async () => {
    const t = cmsTestApp();
    as(t, "user");
    const res = await t.call("POST", "acme/key-pairs");
    expect([res.status, res.body.code]).toEqual([403, "forbidden"]);
    expect((await t.call("POST", "acme/site-tokens")).status).toBe(200);
  });

  it("bounds an API key to its allowlist, whoever owns it", async () => {
    const t = cmsTestApp();
    const key = (tools: string[]) =>
      t.as({
        userId: "usr_ana",
        method: "apiKey",
        apiKey: true,
        role: "owner",
        permissions: { self: tools },
      });
    key(["CMS_READ", "CMS_WRITE", "CMS_SITE_TOKEN_ISSUE"]);
    expect((await t.call("POST", "acme/key-pairs")).status).toBe(403);
    key(["analytics:settings.write"]);
    expect((await t.call("POST", "acme/key-pairs")).status).toBe(200);
  });

  it("issues nothing while the switch is off, and site tokens still work", async () => {
    setGlobalSettings({ ...enabled, analyticsKeyPairsEnabled: false });
    const t = cmsTestApp();
    as(t, "owner");
    const res = await t.call("POST", "acme/key-pairs");
    expect([res.status, res.body.code]).toEqual([503, "key_pairs_disabled"]);
    expect((await t.call("GET", "acme/site-tokens")).body.tokens).toEqual([]);
    expect((await t.call("POST", "acme/site-tokens")).status).toBe(200);
  });

  it("issues neither key when the analytics id isn't proven", async () => {
    decoSites = [{ id: 42 }];
    const t = cmsTestApp({ siteSource: "project-create" });
    as(t, "owner");
    const res = await t.call("POST", "acme/key-pairs");
    expect([res.status, res.body.code]).toEqual([
      409,
      "analytics_site_unproven",
    ]);
    expect(Object.keys(res.body).sort()).toEqual(["code", "error"]);
    await nothingIssued(t);
  });

  it("answers 503 with no key while the analytics id can't be checked", async () => {
    fetchSpy.mockImplementation(
      (async () =>
        new Response("down", { status: 500 })) as unknown as typeof fetch,
    );
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const t = cmsTestApp();
      as(t, "owner");
      const res = await t.call("POST", "acme/key-pairs");
      expect([res.status, res.body.code]).toEqual([
        503,
        "analytics_site_unavailable",
      ]);
      expect(Object.keys(res.body).sort()).toEqual(["code", "error"]);
      await nothingIssued(t);
    } finally {
      errors.mockRestore();
    }
  });

  it("records who issued each key and logs it once, without listing it or logging a key", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const t = cmsTestApp();
      as(t, "owner");
      const pair = (await t.call("POST", "acme/key-pairs")).body;
      const single = (await t.call("POST", "acme/site-tokens")).body;
      const issuedBy = { userId: "usr_ana", method: "mcpOAuth" };
      expect(await t.kv.get("org_1", "site-tokens:acme")).toEqual({
        tokens: [
          { ...pair.record, issuedBy },
          { ...single.record, issuedBy },
        ],
      });
      const listed = (await t.call("GET", "acme/site-tokens")).body;
      expect(listed.tokens).toEqual([pair.record, single.record]);
      expect(JSON.stringify([listed, pair, single])).not.toContain("usr_ana");

      const line = (audit: string, kid: string) => ({
        audit,
        kid,
        organization_id: "org_1",
        site: "acme",
        actor_user_id: "usr_ana",
        auth_method: "mcpOAuth",
        api_key_id: null,
        impersonated_by: null,
      });
      expect(info.mock.calls.map(([text]) => JSON.parse(text))).toEqual([
        line("site_key_pair_issued", pair.record.kid),
        line("site_token_issued", single.record.kid),
      ]);
    } finally {
      info.mockRestore();
    }
  });

  it("answers 404 for a site of an organization the caller isn't in", async () => {
    const t = cmsTestApp({ sites: { acme: "org_2" } });
    as(t, "owner");
    expect((await t.call("POST", "acme/key-pairs")).status).toBe(404);
  });
});
