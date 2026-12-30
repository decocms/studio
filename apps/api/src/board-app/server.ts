/**
 * The task board as an MCP app (`/api/:org/mcp/board`): the web's own board in
 * any MCP host, behind Studio's sign-in, with the access the person has in
 * Studio. The page (apps/web/src/board-app) comes from Studio's origin.
 */
import { sharedJsonSchemaValidator } from "@decocms/mcp-utils";
import type { McpUiResourceMeta } from "@decocms/shared/mcp-apps/types";
import { BOARD_APP_ASSET } from "@decocms/shared/task-board-app";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  getToolRegistration,
  type RegistrableTool,
} from "@/tools/management-registration";
import pkg from "../../package.json" with { type: "json" };
import { studioOrigin } from "./files";
import {
  BOARD_PAGE_URI,
  TASK_BOARD_APP_CHANGES,
  TASK_BOARD_APP_READ,
  TASK_BOARD_APP_UPLOAD_LINK,
  TASK_BOARD_APP_WRITE,
  TASK_BOARD_OPEN,
} from "./tools";

const TOOLS = [
  TASK_BOARD_OPEN,
  TASK_BOARD_APP_READ,
  TASK_BOARD_APP_WRITE,
  TASK_BOARD_APP_CHANGES,
  TASK_BOARD_APP_UPLOAD_LINK,
] as unknown as RegistrableTool[];

const PAGE_MIME_TYPE = "text/html;profile=mcp-app";

export function boardAppServer(title: string): McpServer {
  const server = new McpServer(
    { name: "studio-task-board", title, version: pkg.version },
    {
      capabilities: { tools: {}, resources: {} },
      jsonSchemaValidator: sharedJsonSchemaValidator,
    },
  );
  for (const tool of TOOLS) {
    const { config, handler } = getToolRegistration(tool);
    server.registerTool(tool.name, config, handler);
  }
  const origin = studioOrigin();
  const ui: McpUiResourceMeta = {
    // It connects for one thing: to store an attached file through a link.
    csp: { resourceDomains: [origin], connectDomains: [origin] },
    permissions: { clipboardWrite: {} },
  };
  server.registerResource(
    "task-board",
    BOARD_PAGE_URI,
    { title, mimeType: PAGE_MIME_TYPE, _meta: { ui } },
    () => ({
      contents: [
        {
          uri: BOARD_PAGE_URI,
          mimeType: PAGE_MIME_TYPE,
          text: boardPage(origin),
          _meta: { ui },
        },
      ],
    }),
  );
  return server;
}

/** One script and one style, whole: an open page asks Studio for no other file,
 *  so a new release of Studio takes nothing from it. */
function boardPage(origin: string): string {
  const asset = `${origin}${BOARD_APP_ASSET}`;
  return `<!doctype html>
<html translate="no">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tasks</title>
<script>document.documentElement.classList.toggle("dark", matchMedia("(prefers-color-scheme: dark)").matches)</script>
<link rel="stylesheet" crossorigin href="${asset}.css?build=${pkg.version}">
<script type="module" crossorigin src="${asset}.js?build=${pkg.version}"></script>
</head>
<body><div id="root" data-studio="${origin}"></div></body>
</html>`;
}
