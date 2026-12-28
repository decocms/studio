import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { withRuntime } from "./index.ts";
import { State } from "./state.ts";
import {
  createMCPServer,
  createPublicPrompt,
  createPublicResource,
  createTool,
  type AppContext,
} from "./tools.ts";

describe("createMCPServer tools", () => {
  it("passes vault bootstrap data to onInstall", async () => {
    const vault = {
      baseUrl: "https://studio.example.com",
      org: "test-org",
      subjectConnectionId: "conn_subject",
      token: "studio_wlt_test",
    };
    let receivedVault: unknown;

    const server = createMCPServer({
      configuration: {
        state: z.object({}),
        onInstall: async (_env, ctx) => {
          receivedVault = ctx.vault;
        },
      },
    });

    const requestContext = {
      state: {},
      token: "runtime-token",
      studioUrl: "https://studio.example.com",
      meshUrl: "https://studio.example.com",
      ensureAuthenticated: () => undefined,
      connectionId: "conn_subject",
    };
    const runtimeContext = {
      env: {
        STUDIO_APP_DEPLOYMENT_ID: "deployment_123",
        MESH_APP_DEPLOYMENT_ID: "deployment_123",
        IS_LOCAL: true,
        STUDIO_REQUEST_CONTEXT: requestContext,
        MESH_REQUEST_CONTEXT: requestContext,
      },
      ctx: { waitUntil: () => {} },
    } satisfies AppContext;

    await State.run(runtimeContext, () =>
      server.callTool({
        toolCallId: "ON_MCP_CONFIGURATION",
        toolCallInput: {
          state: {},
          scopes: [],
          firstRun: true,
          vault,
        },
      }),
    );

    expect(receivedVault).toEqual(vault);
  });

  it("passes vault bootstrap data to onChange", async () => {
    const vault = {
      baseUrl: "https://studio.example.com",
      org: "test-org",
      subjectConnectionId: "conn_subject",
      token: "studio_wlt_test",
    };
    let receivedVault: unknown;

    const server = createMCPServer({
      configuration: {
        state: z.object({}),
        onChange: async (_env, ctx) => {
          receivedVault = ctx.vault;
        },
      },
    });

    const requestContext = {
      state: {},
      token: "runtime-token",
      studioUrl: "https://studio.example.com",
      meshUrl: "https://studio.example.com",
      ensureAuthenticated: () => undefined,
      connectionId: "conn_subject",
    };
    const runtimeContext = {
      env: {
        STUDIO_APP_DEPLOYMENT_ID: "deployment_123",
        MESH_APP_DEPLOYMENT_ID: "deployment_123",
        IS_LOCAL: true,
        STUDIO_REQUEST_CONTEXT: requestContext,
        MESH_REQUEST_CONTEXT: requestContext,
      },
      ctx: { waitUntil: () => {} },
    } satisfies AppContext;

    await State.run(runtimeContext, () =>
      server.callTool({
        toolCallId: "ON_MCP_CONFIGURATION",
        toolCallInput: {
          state: {},
          scopes: [],
          firstRun: false,
          vault,
        },
      }),
    );

    expect(receivedVault).toEqual(vault);
  });
});

describe("createMCPServer factories and request env", () => {
  type Env = { MESH_REQUEST_CONTEXT: { authorization?: string } };
  const tokenOf = (env: Env) => env.MESH_REQUEST_CONTEXT.authorization;

  const createRuntime = () => {
    const builds = { tools: 0 };
    const runtime = withRuntime<Env>({
      tools: [
        (env) => {
          builds.tools++;
          return createTool({
            id: "WHOAMI",
            inputSchema: z.object({}),
            execute: async () => ({ token: tokenOf(env as unknown as Env) }),
          });
        },
      ],
      prompts: (env) => [
        createPublicPrompt({
          name: "whoami",
          execute: () => ({
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: String(tokenOf(env as unknown as Env)),
                },
              },
            ],
          }),
        }),
      ],
      resources: [
        (env) =>
          createPublicResource({
            uri: "whoami://token",
            name: "whoami",
            read: ({ uri }) => ({
              uri: uri.href,
              text: String(tokenOf(env as unknown as Env)),
            }),
          }),
      ],
    });
    return { runtime, builds };
  };

  const rpc = async (
    runtime: ReturnType<typeof createRuntime>["runtime"],
    token: string,
    method: string,
    params: Record<string, unknown>,
  ) => {
    const response = await runtime.fetch(
      new Request("https://runtime.example.com/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      { IS_LOCAL: false } as never,
    );
    const text = await response.text();
    const data = text.startsWith("{")
      ? text
      : (
          text.split("\n").find((line) => line.startsWith("data: ")) ?? ""
        ).slice(6);
    const parsed = JSON.parse(data);
    if (!parsed.result) throw new Error(JSON.stringify(parsed));
    return parsed.result;
  };

  it("runs each factory-built tool with the env of the request being served", async () => {
    const { runtime } = createRuntime();
    const seen = [];
    for (const token of ["token-a", "token-b", "token-a"]) {
      const result = await rpc(runtime, token, "tools/call", {
        name: "WHOAMI",
        arguments: {},
      });
      seen.push(result.structuredContent.token);
    }
    expect(seen).toEqual(["token-a", "token-b", "token-a"]);
  });

  it("does the same for prompts and resources built by factories", async () => {
    const { runtime } = createRuntime();
    const prompts = [];
    const resources = [];
    for (const token of ["token-a", "token-b"]) {
      const prompt = await rpc(runtime, token, "prompts/get", {
        name: "whoami",
        arguments: {},
      });
      prompts.push(prompt.messages[0].content.text);
      const resource = await rpc(runtime, token, "resources/read", {
        uri: "whoami://token",
      });
      resources.push(resource.contents[0].text);
    }
    expect(prompts).toEqual(["token-a", "token-b"]);
    expect(resources).toEqual(["token-a", "token-b"]);
  });

  it("runs /mcp/call-tool with the env of the request being served", async () => {
    const { runtime } = createRuntime();
    const seen = [];
    for (const token of ["token-a", "token-b"]) {
      const response = await runtime.fetch(
        new Request("https://runtime.example.com/mcp/call-tool/WHOAMI", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({}),
        }),
        { IS_LOCAL: false } as never,
      );
      seen.push(((await response.json()) as { token: string }).token);
    }
    expect(seen).toEqual(["token-a", "token-b"]);
  });

  it("builds definitions once: tools/list does not call factories again", async () => {
    const { runtime, builds } = createRuntime();
    await rpc(runtime, "token-a", "tools/list", {});
    await rpc(runtime, "token-b", "tools/list", {});
    expect(builds.tools).toBe(1);
  });
});
