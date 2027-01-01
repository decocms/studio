/**
 * Membership admits a caller to the decofile routes; the CMS permission is
 * what bounds an API key to its allowlist, as on the hosted CMS routes. A
 * key without CMS_PUBLISH cannot merge a draft into the default branch, and
 * one without CMS_WRITE cannot write a draft.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { ForbiddenError } from "@/core/access-control";
import type { StudioContext } from "@/core/studio-context";
import type { Env } from "../hono-env";
import { createDecofileRoutes } from "./decofile";

const ORG = "org";

/** A caller holding only `granted`; records every permission checked. */
function setup(granted: string[]) {
  const checked: string[] = [];
  const opened: string[] = [];
  const ctx = {
    organization: { id: ORG, slug: ORG },
    auth: { user: { id: "user", role: "member" } },
    access: {
      getRole: () => "member",
      check: async (...resources: string[]) => {
        checked.push(...resources);
        if (!resources.some((r) => granted.includes(r))) {
          throw new ForbiddenError(`Access denied to: ${resources.join(", ")}`);
        }
      },
    },
    storage: {
      organizationSettings: { get: async () => ({ flags: {} }) },
      virtualMcps: {
        findById: async (id: string) => ({
          id,
          organization_id: ORG,
          metadata: {
            previewServerUrl: "https://www.acme.test",
            repository: { owner: "acme", name: "site" },
          },
          connections: [],
        }),
      },
    },
  } as unknown as StudioContext;
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("studioContext", ctx);
    await next();
  });
  app.route(
    "/decofile",
    createDecofileRoutes({
      repoClientFor: async () => {
        opened.push("repo");
        throw new Error("repository reached");
      },
      hasCms: async () => true,
    }),
  );
  return { app, checked, opened };
}

describe("decofile routes bound an API key to its CMS permissions", () => {
  it("refuses a publish without CMS_PUBLISH, before the repository", async () => {
    const { app, checked, opened } = setup(["CMS_READ", "CMS_WRITE"]);
    const res = await app.request("/decofile/p1/draft/publish", {
      method: "POST",
    });
    expect(res.status).toBe(403);
    expect(checked).toEqual(["CMS_PUBLISH"]);
    expect(opened).toEqual([]);
  });

  it("refuses a draft write without CMS_WRITE", async () => {
    const { app, checked, opened } = setup(["CMS_READ"]);
    const res = await app.request("/decofile/p1/draft", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ set: {} }),
    });
    expect(res.status).toBe(403);
    expect(checked).toEqual(["CMS_WRITE"]);
    expect(opened).toEqual([]);
  });

  it("refuses a read without CMS_READ", async () => {
    const { app, checked } = setup([]);
    const res = await app.request("/decofile/p1/draft/status");
    expect(res.status).toBe(403);
    expect(checked).toEqual(["CMS_READ"]);
  });

  it("lets a caller holding CMS_PUBLISH past the gate", async () => {
    const { app, checked } = setup(["CMS_PUBLISH"]);
    const res = await app.request("/decofile/p1/draft/publish", {
      method: "POST",
    });
    expect(checked).toEqual(["CMS_PUBLISH"]);
    expect(res.status).not.toBe(403);
  });
});
