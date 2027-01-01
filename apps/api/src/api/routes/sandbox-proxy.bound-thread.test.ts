/**
 * A run's key is bound to one thread. On the sandbox routes it reaches that
 * thread's sandbox and nothing else, as on the board and thread MCP routes:
 * refused before the project is even looked up.
 */

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import type { Env } from "../hono-env";
import { createSandboxRoutes } from "./sandbox-proxy";

const ORG = "org_1";

function setup(boundThreadId?: string) {
  const lookedUp: string[] = [];
  const ctx = {
    organization: { id: ORG, slug: "org-1" },
    auth: {
      user: { id: "user_1", role: "member" },
      ...(boundThreadId ? { boundThreadId } : {}),
    },
    access: { check: async () => {} },
    storage: {
      virtualMcps: {
        // Not found: a request that gets past the gate answers 404.
        findById: async (id: string) => {
          lookedUp.push(id);
          return null;
        },
      },
    },
  } as unknown as StudioContext;
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("studioContext", ctx);
    await next();
  });
  app.route("/sandbox", createSandboxRoutes());
  const bash = (branch: string) =>
    app.request(`/sandbox/vmcp_1/${encodeURIComponent(branch)}/bash`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "true" }),
    });
  return { bash, lookedUp };
}

describe("sandbox routes with a thread-bound key", () => {
  it("refuse another thread's sandbox", async () => {
    const { bash, lookedUp } = setup("thrd_a");
    const res = await bash("thread:thrd_b");
    expect(res.status).toBe(403);
    expect(lookedUp).toEqual([]);
  });

  it("refuse a sandbox that is not thread-scoped", async () => {
    const { bash, lookedUp } = setup("thrd_a");
    const res = await bash("main");
    expect(res.status).toBe(403);
    expect(lookedUp).toEqual([]);
  });

  it("let the key reach its own thread's sandbox", async () => {
    const { bash, lookedUp } = setup("thrd_a");
    const res = await bash("thread:thrd_a");
    expect(res.status).toBe(404);
    expect(lookedUp).toEqual(["vmcp_1"]);
  });

  it("leave an unbound caller as before", async () => {
    const { bash, lookedUp } = setup();
    const res = await bash("thread:thrd_b");
    expect(res.status).toBe(404);
    expect(lookedUp).toEqual(["vmcp_1"]);
  });
});
