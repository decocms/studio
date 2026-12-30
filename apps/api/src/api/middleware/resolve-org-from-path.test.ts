import { describe, expect, it } from "bun:test";
import { type Context, Hono } from "hono";
import type { StudioContext } from "../../core/studio-context";
import {
  isAnonymousOrgRoute,
  isServiceTokenPath,
  resolveOrgFromPath,
} from "./resolve-org-from-path";

describe("isServiceTokenPath", () => {
  it("matches every service-token route, and only directly under /api/:org", () => {
    expect(
      isServiceTokenPath("/api/org_1/vault/connections/conn_x/access-token"),
    ).toBe(true);
    expect(
      isServiceTokenPath("/api/org_1/vault/connections/conn_x/configuration"),
    ).toBe(true);
    expect(isServiceTokenPath("/api/org_1/internal/task-board/import")).toBe(
      true,
    );
    expect(isServiceTokenPath("/api/org_1/internal/task-board/resolve")).toBe(
      true,
    );
    expect(
      isServiceTokenPath(
        "/api/org_1/internal/commerce-diagnostic/share-invite",
      ),
    ).toBe(true);
    expect(isServiceTokenPath("/api/org_1/internal/organization-notices")).toBe(
      true,
    );
    expect(isServiceTokenPath("/api/org_1/internal/repositories/resolve")).toBe(
      true,
    );
    for (const route of ["events", "uploads"]) {
      expect(
        isServiceTokenPath(`/api/org_1/channels/connections/chan_x/${route}`),
      ).toBe(true);
    }
    for (const route of [
      "tree",
      "file",
      "search",
      "change-requests",
      "commits",
    ]) {
      expect(
        isServiceTokenPath(`/api/org_1/internal/repositories/repo_x/${route}`),
      ).toBe(true);
    }
  });

  it("rejects everything else", () => {
    // Other org routes never resolve by id.
    expect(isServiceTokenPath("/api/org_1/tools/TASK_BOARD_ITEM_CREATE")).toBe(
      false,
    );
    // Wrong arity / truncated shapes.
    expect(
      isServiceTokenPath("/api/org_1/vault/connections/access-token"),
    ).toBe(false);
    expect(isServiceTokenPath("/api/org_1/internal/task-board")).toBe(false);
    // Per-route, not a wildcard under the id.
    expect(
      isServiceTokenPath("/api/org_1/internal/repositories/repo_x/archive"),
    ).toBe(false);
    expect(isServiceTokenPath("/api/org_1/internal/repositories")).toBe(false);
    expect(
      isServiceTokenPath("/api/org_1/internal/repositories/repo_x/tree/extra"),
    ).toBe(false);
    expect(
      isServiceTokenPath("/api/org_1/internal/task-board/import/extra"),
    ).toBe(false);
    expect(
      isServiceTokenPath("/api/org_1/internal/task-board/resolve/extra"),
    ).toBe(false);
    // The old suffix regex matched ANY path ending in a service suffix — a
    // deeper path (e.g. an MCP proxy echoing it) must NOT resolve by id.
    expect(
      isServiceTokenPath(
        "/api/org_1/mcp/conn/vault/connections/conn_x/access-token",
      ),
    ).toBe(false);
    // Outside the /api/:org mount.
    expect(isServiceTokenPath("/vault/connections/conn_x/access-token")).toBe(
      false,
    );
  });
});

const anonymousAllowed = (path: string, method = "GET") =>
  isAnonymousOrgRoute({ req: { path, method } } as unknown as Context);

describe("isAnonymousOrgRoute", () => {
  it("admits routes that carry their own credential", () => {
    for (const path of [
      "/api/acme/mcp",
      "/api/acme/mcp/conn_x",
      "/api/acme/mcp/self",
      "/api/acme/mcp/board",
      "/api/acme/mcp/board/vmcp_x,vmcp_y",
      "/api/acme/mcp/board/vmcp_x/.well-known/oauth-protected-resource",
      "/api/acme/mcp/gateway/vmcp_x",
      "/api/acme/mcp/virtual-mcp/vmcp_x",
      "/api/acme/mcp/thread/thrd_x",
      "/api/acme/mcp/task-run/thrd_x",
      "/api/acme/mcp/.well-known/oauth-protected-resource",
      "/api/acme/mcp/conn_x/.well-known/oauth-protected-resource",
      "/api/acme/mcp/gateway/vmcp_x/.well-known/oauth-protected-resource/x",
      "/api/acme/oauth-proxy/conn_x/token",
      "/api/acme/vault/connections/batch",
      "/api/acme/trigger-callback",
      "/api/acme/webhooks/trg_x",
      "/api/acme/webhooks/trg_x/tok",
      "/api/acme/dev-assets/a/b.png",
      "/api/acme/decofile/vmcp_x/main",
      "/api/acme/decofile/vmcp_x/main/meta",
      "/api/acme/internal/task-board/import",
      "/api/acme/fs/vol/read",
      "/api/acme%2Fco/fs/vol/read",
      "/api/acme/fs/vol/image/tok",
    ]) {
      expect(anonymousAllowed(path)).toBe(true);
    }
    expect(anonymousAllowed("/api/acme/fs/vol/unlock", "POST")).toBe(true);
    expect(anonymousAllowed("/api/acme/fs/vol/upload/tok", "PUT")).toBe(true);
  });

  it("rejects every other org-scoped route", () => {
    for (const path of [
      "/api/acme/home-next-actions",
      "/api/acme/notice",
      "/api/acme/mcp/conn_x/call-tool/SOME_TOOL",
      "/api/acme/mcp/conn_x/ui-resource",
      "/api/acme/hosting/site/env",
      "/api/acme/kv/key",
      "/api/acme/fs/vol/list",
      "/api/acme/decopilot/allowed-models",
      "/api/acme/files/key",
      "/api/acme/decofile",
      "/api/acme",
    ]) {
      expect(anonymousAllowed(path)).toBe(false);
    }
    // Public-share carve-outs are method-specific.
    expect(anonymousAllowed("/api/acme/fs/vol/read", "POST")).toBe(false);
    // They sit directly under /api/:org: a deeper path that ends like one must
    // NOT count as one.
    for (const [method, link] of [
      ["GET", "fs/vol/read"],
      ["POST", "fs/vol/unlock"],
      ["PUT", "fs/vol/upload/tok"],
    ] as const) {
      expect(anonymousAllowed(`/api/acme/mcp/conn_x/${link}`, method)).toBe(
        false,
      );
    }
  });
});

describe("resolveOrgFromPath (anonymous caller)", () => {
  const buildApp = () => {
    let dbTouched = false;
    const db = new Proxy(
      {},
      {
        get() {
          dbTouched = true;
          throw new Error("db must not be queried for a rejected request");
        },
      },
    );
    const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use("*", async (c, next) => {
      c.set("studioContext", { auth: {}, db } as unknown as StudioContext);
      await next();
    });
    app.use("/api/:org/*", resolveOrgFromPath);
    app.all("/api/:org/*", (c) => c.json({ reached: true }));
    return { app, dbTouched: () => dbTouched };
  };

  it("401s a member-only route before looking up the org", async () => {
    const { app, dbTouched } = buildApp();
    for (const path of [
      "/api/acme/home-next-actions",
      "/api/acme/notice",
      "/api/acme/mcp/conn_x/call-tool/SOME_TOOL",
    ]) {
      const res = await app.request(path, { method: "POST" });
      expect(res.status).toBe(401);
    }
    const res = await app.request("/api/no-such-org/home-next-actions");
    expect(res.status).toBe(401);
    expect(dbTouched()).toBe(false);
  });

  it("sends a browser navigation to login", async () => {
    const { app } = buildApp();
    const res = await app.request("/api/acme/home-next-actions", {
      headers: { "sec-fetch-dest": "document" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "/login?next=%2Fapi%2Facme%2Fhome-next-actions",
    );
  });
});
