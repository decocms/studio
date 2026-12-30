/**
 * REST tool-dispatch endpoints.
 *
 * The web client invokes builtin/management tools over plain REST here instead
 * of MCP. The tool name in the path is the permission identifier — the same one
 * the MCP `/mcp/self` path used — enforced by the tool handler's own
 * `ctx.access.check()`. Auth + org membership are already established by the
 * global context factory and `resolveOrgFromPath`, so no MCP-specific auth is
 * needed.
 *
 *   POST /api/:org/tools/:toolName   call a tool (body = arguments)
 *   GET  /api/:org/tools             list the tools visible to this org
 *
 * A caller whose key is bound to a thread (a sandbox run using the `decocms`
 * CLI) gets that thread's surface, as on the thread MCP (`thread-mcp.ts`).
 */
import { Hono } from "hono";
import { z } from "zod";
import { TOOL_BY_NAME } from "../../tools";
import { getToolRegistration } from "../../tools/management-registration";
import type { Env } from "../hono-env";
import { callTool, findCallableTool, threadSurface } from "../utils/tool-call";

const toJsonSchema = (schema: unknown): unknown => {
  if (!schema || typeof schema !== "object") return undefined;
  try {
    return z.toJSONSchema(schema as z.ZodType);
  } catch {
    return undefined;
  }
};

/** `application/json`, with or without parameters. */
export function isJsonContentType(value: string | undefined): boolean {
  return value?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

export const createToolsRestRoutes = () => {
  const app = new Hono<Env>();

  // GET /api/:org/tools — MCP `listTools` parity (tool metadata, not a call).
  app.get("/", async (c) => {
    const surface = await threadSurface(c.get("studioContext"));
    const tools = surface ? surface.tools : [...TOOL_BY_NAME.values()];
    const list = tools.map((tool) => {
      const { config } = getToolRegistration(tool);
      return {
        name: tool.name,
        description: config.description,
        inputSchema: toJsonSchema(config.inputSchema),
        outputSchema: toJsonSchema(config.outputSchema),
        annotations: config.annotations,
        _meta: config._meta,
      };
    });
    return c.json({ tools: list });
  });

  // POST /api/:org/tools/:toolName — call a builtin tool.
  app.post("/:toolName", async (c) => {
    const ctx = c.get("studioContext");
    const toolName = c.req.param("toolName");

    // Manual tool-identifier check: 404 if the name isn't part of the builtin
    // tool surface.
    const callable = await findCallableTool(ctx, toolName);
    if (!callable) {
      return c.json({ error: `Unknown tool: ${toolName}` }, 404);
    }

    // Body is the tool arguments (may be empty for no-arg tools). Arguments
    // must come as JSON: a browser can send text/plain or a form to another
    // site with the person's cookies and no preflight, and a tool call must
    // never be something a page elsewhere can make for them.
    let rawInput: unknown;
    try {
      const text = await c.req.text();
      if (text && !isJsonContentType(c.req.header("content-type"))) {
        return c.json({ error: "Content-Type must be application/json" }, 415);
      }
      rawInput = text ? JSON.parse(text) : {};
    } catch {
      return c.json({ error: "Request body must be valid JSON" }, 400);
    }

    const { status, body } = await callTool(ctx, callable, rawInput);
    if (status === 429 && typeof body.retryAfterMs === "number") {
      c.header(
        "Retry-After",
        String(Math.max(1, Math.ceil(body.retryAfterMs / 1000))),
      );
    }
    return c.json(body, status);
  });

  return app;
};
