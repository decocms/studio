/**
 * The task board as an MCP app.
 *
 *   POST /api/:org/mcp/board               the organization's board
 *   POST /api/:org/mcp/board/:projectIds   the board of one project, or of
 *                                          several, comma-separated
 *
 * The person is whoever Studio's sign-in says, and the organization's rules
 * ran before this (`resolveOrgFromPath`, SSO). A project the caller's role
 * hides is answered as one that doesn't exist.
 */
import { isProjectAllowed } from "@decocms/shared/auth/project-scope";
import { isScopableProject } from "@decocms/shared/sdk";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type Context, Hono } from "hono";
import { boardAppServer } from "@/board-app/server";
import { resolveCallerProjectScope } from "@/core/project-scope";
import { requireOrganization, type StudioContext } from "@/core/studio-context";
import { managementContextStore } from "@/tools";
import { serveMcpRequest } from "../utils/serve-mcp";

type BoardMcpEnv = { Variables: { studioContext: StudioContext } };

async function serveBoard(
  c: Context<BoardMcpEnv>,
  ctx: StudioContext,
  boardName: string,
): Promise<Response> {
  // A per-request server has no standalone stream to offer.
  if (c.req.method === "GET") return c.body(null, 405, { Allow: "POST" });
  // A run's key reaches its own thread's tools and nothing else.
  if (ctx.auth.boundThreadId) {
    return c.json({ error: "This key is bound to a thread" }, 403);
  }
  const server = boardAppServer(`Tasks · ${boardName}`);
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse:
      c.req.raw.headers.get("Accept")?.includes("application/json") ?? false,
  });
  await server.connect(transport);
  return managementContextStore.run(ctx, () =>
    serveMcpRequest(server, transport, c.req.raw, "mcp:board"),
  );
}

export const createBoardMcpRoutes = () => {
  const app = new Hono<BoardMcpEnv>();

  app.all("/", (c) => {
    const ctx = c.get("studioContext");
    return serveBoard(c, ctx, ctx.organization?.name ?? "");
  });

  app.all("/:projectIds", async (c) => {
    const ctx = c.get("studioContext");
    const ids = [...new Set(c.req.param("projectIds").split(","))];
    const [scope, orgProjects] = await Promise.all([
      resolveCallerProjectScope(ctx),
      ctx.storage.virtualMcps.list(requireOrganization(ctx).id),
    ]);
    const reachable = orgProjects.filter(
      (project) =>
        isScopableProject(project) && isProjectAllowed(scope, project.id),
    );
    const projects = ids.flatMap(
      (id) => reachable.find((project) => project.id === id) ?? [],
    );
    if (projects.length < ids.length) {
      return c.json({ error: "Project not found" }, 404);
    }
    return serveBoard(
      c,
      { ...ctx, addressedProjects: ids },
      projects.map((project) => project.title).join(", "),
    );
  });

  return app;
};
