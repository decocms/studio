/**
 * A product that shows MCP Apps, as small as the spec allows: it opens a
 * tool's page in a sandboxed frame on an origin of its own, under the CSP the
 * page's resource asks for, and makes the page's tool calls with the person's
 * OAuth token. The page has no cookie of Studio and never sees the token.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FrameLocator, Page } from "@playwright/test";

interface AppResource {
  text: string;
  _meta?: {
    ui?: { csp?: { resourceDomains?: string[]; connectDomains?: string[] } };
  };
}

export interface AppHost {
  app: FrameLocator;
  /** The addresses the page asked to open. */
  opened: string[];
  /** Fails the page's next calls of a tool, as a host that limits them does. */
  failNext: (tool: string, calls?: number) => void;
  close: () => Promise<void>;
}

function contentSecurityPolicy({ _meta }: AppResource): string {
  const { resourceDomains = [], connectDomains = [] } = _meta?.ui?.csp ?? {};
  const resources = resourceDomains.join(" ");
  return [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' ${resources}`,
    `style-src 'self' 'unsafe-inline' ${resources}`,
    `img-src 'self' data: ${resources}`,
    `font-src 'self' ${resources}`,
    `connect-src 'self' ${connectDomains.join(" ")}`,
    "base-uri 'self'",
  ].join("; ");
}

const hostPage = (appUrl: string) => `<!doctype html>
<style>html, body, iframe { display: block; width: 100%; height: 100%; margin: 0; border: 0 }</style>
<iframe sandbox="allow-scripts allow-same-origin allow-forms" src="${appUrl}"></iframe>
<script>
addEventListener("message", async ({ data, source }) => {
  if (!data?.method || data.id === undefined) return;
  const result = await answerApp(data.method, data.params);
  source.postMessage({ jsonrpc: "2.0", id: data.id, result }, "*");
});
</script>`;

export async function openMcpApp(
  page: Page,
  {
    endpoint,
    token,
    uri,
    theme = "light",
  }: {
    endpoint: string;
    token: string;
    uri: string;
    theme?: "light" | "dark";
  },
): Promise<AppHost> {
  const ask = async (method: string, params: unknown) => {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
    return ((await res.json()) as { result: unknown }).result;
  };
  const { contents } = (await ask("resources/read", { uri })) as {
    contents: [AppResource];
  };
  const [resource] = contents;

  // `localhost` for the host and `127.0.0.1` for the page: two origins.
  const server = createServer((request, response) => {
    const isApp = request.url === "/app";
    const { port } = server.address() as AddressInfo;
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      ...(isApp && {
        "content-security-policy": contentSecurityPolicy(resource),
      }),
    });
    response.end(
      isApp ? resource.text : hostPage(`http://127.0.0.1:${port}/app`),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));

  const opened: string[] = [];
  const failing: string[] = [];
  await page.exposeFunction(
    "answerApp",
    async (method: string, params: { url?: string; name?: string }) => {
      switch (method) {
        case "ui/initialize":
          return {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "mcp-app-host", version: "1.0.0" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: {
              theme,
              locale: "en-US",
              containerDimensions: { ...page.viewportSize() },
            },
          };
        case "tools/call": {
          const failure = failing.indexOf(params.name ?? "");
          if (failure < 0) return ask(method, params);
          failing.splice(failure, 1);
          return {
            isError: true,
            content: [{ type: "text", text: "Too many calls" }],
          };
        }
        case "ui/open-link":
          opened.push(params.url ?? "");
          return {};
        default:
          return {};
      }
    },
  );
  const { port } = server.address() as AddressInfo;
  await page.goto(`http://localhost:${port}/`);
  return {
    app: page.frameLocator("iframe"),
    opened,
    failNext: (tool, calls = 1) => {
      failing.push(...Array<string>(calls).fill(tool));
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
