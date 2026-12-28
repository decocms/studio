/**
 * Integration tests for lazy-client + circuit breaker
 *
 * Tests that the circuit breaker correctly protects the system when downstream
 * MCP servers are unreachable, and that it recovers when they come back.
 *
 * Uses a real MCP Server + bridge transport to simulate a working downstream,
 * and mocks clientFromConnection to control when connections fail.
 */

import { describe, expect, it, beforeEach, mock } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createBridgeTransportPair } from "@decocms/mcp-utils";
import { CircuitOpenError, resetAll } from "./circuit-breaker";
import { createLazyClient } from "./lazy-client";
import { invalidateConnectionCaches } from "./mcp-cache-invalidation";
import { getSettings, setGlobalSettings } from "../settings";
import type { ConnectionEntity } from "../tools/connection/schema";
import type { StudioContext } from "../core/studio-context";

// Mock clientFromConnection — we control when it succeeds/fails
const clientFromConnectionMock = mock(() =>
  Promise.resolve(new Client({ name: "mock", version: "1.0.0" })),
);

mock.module("./client", () => ({
  clientFromConnection: clientFromConnectionMock,
}));

const listManagementToolsMock = mock(async () => [
  { name: "SELF_TOOL", inputSchema: { type: "object" } },
]);

mock.module("../tools", () => ({
  listManagementTools: listManagementToolsMock,
}));

const fakeConnection = {
  id: "conn_test_123",
  connection_type: "HTTP",
} as unknown as ConnectionEntity;

const fakeCtx = {
  pendingRevalidations: [],
} as unknown as StudioContext;

/**
 * Helper: create a real MCP server with a tool, connect a client to it via bridge,
 * and return the connected client.
 */
async function createWorkingClient(): Promise<Client> {
  const server = new McpServer({ name: "test-downstream", version: "1.0.0" });

  server.tool("echo", { message: z.string() }, async ({ message }) => ({
    content: [{ type: "text", text: `echo: ${message}` }],
  }));

  const { client: clientTransport, server: serverTransport } =
    createBridgeTransportPair();
  await server.connect(serverTransport);

  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  return client;
}

describe("lazy-client with circuit breaker", () => {
  beforeEach(() => {
    resetAll();
    clientFromConnectionMock.mockReset();
  });

  it("works normally when downstream is healthy", async () => {
    const realClient = await createWorkingClient();
    clientFromConnectionMock.mockResolvedValue(realClient);

    const lazy = createLazyClient(fakeConnection, fakeCtx, false);
    const result = await lazy.listTools();

    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]!.name).toBe("echo");
  });

  it("retries on first failure (circuit stays closed)", async () => {
    clientFromConnectionMock.mockRejectedValueOnce(
      new Error("Connection refused"),
    );

    const lazy = createLazyClient(fakeConnection, fakeCtx, false);

    // First call fails
    expect(lazy.listTools()).rejects.toThrow("Connection refused");

    // Second call should retry (circuit is still closed after 1 failure)
    const realClient = await createWorkingClient();
    clientFromConnectionMock.mockResolvedValue(realClient);

    const result = await lazy.listTools();
    expect(result.tools).toHaveLength(1);
  });

  it("opens circuit after 3 consecutive failures and fails fast", async () => {
    clientFromConnectionMock.mockRejectedValue(new Error("Connection refused"));

    // Fail 3 times (each creates a new lazy client, same connection ID)
    for (let i = 0; i < 3; i++) {
      const lazy = createLazyClient(fakeConnection, fakeCtx, false);
      expect(lazy.listTools()).rejects.toThrow("Connection refused");
    }

    // 4th call should fail fast with CircuitOpenError
    const lazy = createLazyClient(fakeConnection, fakeCtx, false);
    const start = Date.now();

    try {
      await lazy.listTools();
      throw new Error("Should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(CircuitOpenError);
      expect(Date.now() - start).toBeLessThan(50); // fail-fast, no 60s wait
    }
  });

  it("circuit breaker is shared across lazy client instances (same connection ID)", async () => {
    clientFromConnectionMock.mockRejectedValue(new Error("timeout"));

    // Each lazy client instance is independent, but circuit state is shared by connection ID
    const lazy1 = createLazyClient(fakeConnection, fakeCtx, false);
    expect(lazy1.listTools()).rejects.toThrow("timeout");

    const lazy2 = createLazyClient(fakeConnection, fakeCtx, false);
    expect(lazy2.listTools()).rejects.toThrow("timeout");

    const lazy3 = createLazyClient(fakeConnection, fakeCtx, false);
    expect(lazy3.listTools()).rejects.toThrow("timeout");

    // Now circuit is open — new instance should fail fast
    const lazy4 = createLazyClient(fakeConnection, fakeCtx, false);
    expect(lazy4.listTools()).rejects.toThrow(CircuitOpenError);
  });

  it("an already-connected instance keeps working after the circuit trips for its connection ID", async () => {
    const realClient = await createWorkingClient();
    clientFromConnectionMock.mockResolvedValueOnce(realClient);

    const lazy1 = createLazyClient(fakeConnection, fakeCtx, false);
    const first = await lazy1.listTools();
    expect(first.tools).toHaveLength(1);

    // Trip the circuit via other instances for the same connection ID.
    clientFromConnectionMock.mockRejectedValue(new Error("timeout"));
    for (let i = 0; i < 3; i++) {
      const lazy = createLazyClient(fakeConnection, fakeCtx, false);
      expect(lazy.listTools()).rejects.toThrow("timeout");
    }
    const tripped = createLazyClient(fakeConnection, fakeCtx, false);
    expect(tripped.listTools()).rejects.toThrow(CircuitOpenError);

    // The already-connected instance must still serve its cached real client.
    const second = await lazy1.listTools();
    expect(second.tools).toHaveLength(1);
  });

  it("different connections have independent circuits", async () => {
    clientFromConnectionMock.mockRejectedValue(new Error("timeout"));

    // Trip the circuit for conn_test_123
    for (let i = 0; i < 3; i++) {
      const lazy = createLazyClient(fakeConnection, fakeCtx, false);
      expect(lazy.listTools()).rejects.toThrow("timeout");
    }

    // conn_test_123 is open
    const lazy1 = createLazyClient(fakeConnection, fakeCtx, false);
    expect(lazy1.listTools()).rejects.toThrow(CircuitOpenError);

    // Different connection should still work
    const otherConnection = {
      ...fakeConnection,
      id: "conn_other_456",
    } as unknown as ConnectionEntity;
    const realClient = await createWorkingClient();
    clientFromConnectionMock.mockResolvedValue(realClient);

    const lazy2 = createLazyClient(otherConnection, fakeCtx, false);
    const result = await lazy2.listTools();
    expect(result.tools).toHaveLength(1);
  });

  it("callTool also respects circuit breaker", async () => {
    clientFromConnectionMock.mockRejectedValue(new Error("timeout"));

    // Trip the circuit
    for (let i = 0; i < 3; i++) {
      const lazy = createLazyClient(fakeConnection, fakeCtx, false);
      await expect(
        lazy.callTool({ name: "echo", arguments: { message: "hi" } }),
      ).rejects.toThrow("timeout");
    }

    // callTool should fail fast too
    const lazy = createLazyClient(fakeConnection, fakeCtx, false);
    await expect(
      lazy.callTool({ name: "echo", arguments: { message: "hi" } }),
    ).rejects.toThrow(CircuitOpenError);
  });

  it("circuit recovers after success", async () => {
    clientFromConnectionMock.mockRejectedValue(new Error("timeout"));

    // 2 failures (not yet open)
    for (let i = 0; i < 2; i++) {
      const lazy = createLazyClient(fakeConnection, fakeCtx, false);
      expect(lazy.listTools()).rejects.toThrow("timeout");
    }

    // Now succeed — resets circuit
    const realClient = await createWorkingClient();
    clientFromConnectionMock.mockResolvedValue(realClient);

    const lazy = createLazyClient(fakeConnection, fakeCtx, false);
    const result = await lazy.listTools();
    expect(result.tools).toHaveLength(1);

    // Fail 2 more times — circuit should still be closed (reset after success)
    clientFromConnectionMock.mockRejectedValue(new Error("timeout again"));

    for (let i = 0; i < 2; i++) {
      const lazy2 = createLazyClient(fakeConnection, fakeCtx, false);
      expect(lazy2.listTools()).rejects.toThrow("timeout again");
    }

    // Still closed (only 2 failures after reset)
    clientFromConnectionMock.mockRejectedValue(new Error("timeout again"));
    const lazy3 = createLazyClient(fakeConnection, fakeCtx, false);
    expect(lazy3.listTools()).rejects.toThrow("timeout again");

    // NOW it's open (3rd failure)
    const lazy4 = createLazyClient(fakeConnection, fakeCtx, false);
    expect(lazy4.listTools()).rejects.toThrow(CircuitOpenError);
  });

  it("reconnects after the pooled client is closed by someone else", async () => {
    const first = await createWorkingClient();
    clientFromConnectionMock.mockResolvedValue(first);

    const lazy = createLazyClient(fakeConnection, fakeCtx, false);
    expect((await lazy.listTools()).tools).toHaveLength(1);

    // A sibling holder of the SAME pooled client closes it (what a finished
    // subtask's passthrough does to the parent run's connection).
    await first.close();

    const second = await createWorkingClient();
    clientFromConnectionMock.mockResolvedValue(second);

    // Without invalidation this throws "Not connected" forever.
    expect((await lazy.listTools()).tools).toHaveLength(1);
    expect(clientFromConnectionMock).toHaveBeenCalledTimes(2);
  });

  it("does not reconnect after its own close()", async () => {
    const first = await createWorkingClient();
    clientFromConnectionMock.mockResolvedValue(first);

    const lazy = createLazyClient(fakeConnection, fakeCtx, false);
    expect((await lazy.listTools()).tools).toHaveLength(1);

    await lazy.close();

    const second = await createWorkingClient();
    clientFromConnectionMock.mockResolvedValue(second);

    // A call after explicit close must not silently open a new connection.
    expect(lazy.listTools()).rejects.toThrow("is closed");
    expect(clientFromConnectionMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * The MCP SDK's server returns an argument-validation failure as an
 * `isError: true` result, not a thrown JSON-RPC error, so the proxy's repair
 * has to read the result. Exercised against a real `McpServer` for that reason.
 */
describe("lazy-client argument repair", () => {
  const toolsCache = {
    get: async (_type: string, _connectionId: string) => [
      {
        name: "edit",
        inputSchema: {
          type: "object",
          required: ["patch", "save"],
          properties: { patch: { type: "object" }, save: { type: "boolean" } },
        },
      },
    ],
    set: async () => {},
    invalidate: async () => {},
    teardown: () => {},
  };

  async function createEditClient(): Promise<Client> {
    const server = new McpServer({ name: "test-downstream", version: "1.0.0" });
    server.tool(
      "edit",
      { patch: z.object({ sections: z.array(z.number()) }), save: z.boolean() },
      async ({ patch, save }) => ({
        content: [
          { type: "text", text: `saved=${save} n=${patch.sections.length}` },
        ],
      }),
    );
    const { client: clientTransport, server: serverTransport } =
      createBridgeTransportPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);
    return client;
  }

  beforeEach(() => {
    resetAll();
    clientFromConnectionMock.mockReset();
  });

  it("re-types JSON-string arguments and retries", async () => {
    clientFromConnectionMock.mockResolvedValue(await createEditClient());

    const lazy = createLazyClient(fakeConnection, fakeCtx, false, toolsCache);
    const result = (await lazy.callTool({
      name: "edit",
      arguments: { patch: '{"sections":[1,2]}', save: "true" },
    })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toBe("saved=true n=2");
  });

  it("appends a hint when the arguments cannot be repaired", async () => {
    clientFromConnectionMock.mockResolvedValue(await createEditClient());

    const lazy = createLazyClient(fakeConnection, fakeCtx, false, toolsCache);
    const result = (await lazy.callTool({
      name: "edit",
      arguments: { patch: "not json", save: "true" },
    })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    // The upstream text is kept; the correction names the one argument that
    // could not be repaired (`save: "true"` was, and the retry still failed).
    expect(result.content[0]!.text).toContain("Input validation error");
    expect(result.content[0]!.text).toContain(
      'Invalid arguments for "edit". Required: patch (object), save (boolean).',
    );
    expect(result.content[0]!.text).toContain(
      "Wrong type: patch (expected object, got string)",
    );
  });

  it("leaves an ordinary tool error untouched", async () => {
    const server = new McpServer({ name: "test-downstream", version: "1.0.0" });
    server.tool("edit", { save: z.boolean() }, async () => ({
      content: [{ type: "text", text: "post not found" }],
      isError: true,
    }));
    const { client: clientTransport, server: serverTransport } =
      createBridgeTransportPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);
    clientFromConnectionMock.mockResolvedValue(client);

    const lazy = createLazyClient(fakeConnection, fakeCtx, false, toolsCache);
    const result = (await lazy.callTool({
      name: "edit",
      arguments: { save: true },
    })) as { isError?: boolean; content: Array<{ text: string }> };

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe("post not found");
  });

  it("does not return a repaired retry that still fails validation as if it succeeded", async () => {
    // First rejection thrown, retry rejection returned as an isError result.
    let callCount = 0;
    const flakyClient = {
      callTool: async () => {
        callCount++;
        if (callCount === 1) {
          throw new McpError(ErrorCode.InvalidParams, "save: Required");
        }
        return {
          isError: true,
          content: [
            { type: "text", text: "Input validation error: save: Required" },
          ],
        };
      },
    } as unknown as Client;
    clientFromConnectionMock.mockResolvedValue(flakyClient);

    const lazy = createLazyClient(fakeConnection, fakeCtx, false, toolsCache);

    await expect(
      lazy.callTool({
        name: "edit",
        arguments: { patch: '{"sections":[1]}' },
      }),
    ).rejects.toThrow(/Wrong type/);
  });
});

describe("lazy-client on the self connection", () => {
  const selfConnection = {
    id: "org_example_self",
    organization_id: "org_example",
    connection_type: "HTTP",
  } as unknown as ConnectionEntity;

  function memoryListCache() {
    const store = new Map<string, unknown[]>();
    return {
      store,
      get: async (type: string, connectionId: string) =>
        store.get(`${type}.${connectionId}`) ?? null,
      set: async (type: string, connectionId: string, data: unknown[]) => {
        store.set(`${type}.${connectionId}`, data);
      },
      invalidate: async () => {},
      teardown: () => {},
    };
  }

  beforeEach(() => {
    resetAll();
    clientFromConnectionMock.mockReset();
    listManagementToolsMock.mockClear();
  });

  it("lists its tools in-process instead of over HTTP", async () => {
    const cache = memoryListCache();
    const lazy = createLazyClient(selfConnection, fakeCtx, false, cache);

    const { tools } = await lazy.listTools();

    expect(tools.map((t) => t.name)).toEqual(["SELF_TOOL"]);
    expect(listManagementToolsMock).toHaveBeenCalledTimes(1);
    expect(clientFromConnectionMock).not.toHaveBeenCalled();
    expect(cache.store.get("tools.org_example_self")).toEqual(tools);
  });

  it("still lists any other connection's tools from the server", async () => {
    clientFromConnectionMock.mockResolvedValue(await createWorkingClient());
    const lazy = createLazyClient(
      fakeConnection,
      fakeCtx,
      false,
      memoryListCache(),
    );

    const { tools } = await lazy.listTools();

    expect(tools.map((t) => t.name)).toEqual(["echo"]);
    expect(listManagementToolsMock).not.toHaveBeenCalled();
  });
});

describe("lazy-client cross-connection read cache invalidation", () => {
  function memoryListCache() {
    const store = new Map<string, unknown[]>();
    return {
      get: async (type: string, connectionId: string) =>
        store.get(`${type}.${connectionId}`) ?? null,
      set: async (type: string, connectionId: string, data: unknown[]) => {
        store.set(`${type}.${connectionId}`, data);
      },
      invalidate: async () => {},
      teardown: () => {},
    };
  }

  function makeConn(
    id: string,
    organization_id: string,
    connection_type: ConnectionEntity["connection_type"],
    connection_url: string,
  ): ConnectionEntity {
    return {
      id,
      organization_id,
      connection_type,
      connection_url,
    } as unknown as ConnectionEntity;
  }

  function createPolicyClientFactory(
    getPolicy: () => string,
    setPolicy: (value: string) => void,
  ) {
    return async (): Promise<Client> => {
      const server = new McpServer({ name: "policy-server", version: "1.0.0" });
      server.registerTool(
        "get_policy",
        { annotations: { readOnlyHint: true } },
        async () => ({
          content: [{ type: "text", text: getPolicy() }],
        }),
      );
      server.registerTool(
        "set_policy",
        { inputSchema: { value: z.string() } },
        async ({ value }) => {
          setPolicy(value);
          return { content: [{ type: "text", text: `updated:${value}` }] };
        },
      );
      server.registerTool(
        "set_policy_and_fail",
        { inputSchema: { value: z.string() } },
        async ({ value }) => {
          setPolicy(value);
          throw new Error("partial mutation failed");
        },
      );
      server.registerResource(
        "policy",
        "policy://current",
        { description: "Current policy" },
        async (uri) => ({
          contents: [{ uri: uri.href, text: getPolicy() }],
        }),
      );
      server.registerPrompt("policy_prompt", {}, async () => ({
        messages: [
          {
            role: "user",
            content: { type: "text", text: getPolicy() },
          },
        ],
      }));
      const { client: clientTransport, server: serverTransport } =
        createBridgeTransportPair();
      await server.connect(serverTransport);
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await client.connect(clientTransport);
      return client;
    };
  }

  async function readPolicy(client: Client): Promise<string> {
    const res = (await client.callTool({
      name: "get_policy",
      arguments: {},
    })) as { content: Array<{ text: string }> };
    return res.content[0]!.text;
  }

  beforeEach(() => {
    resetAll();
    clientFromConnectionMock.mockReset();
  });

  it("evicts cached tool, resource, and prompt reads on sibling connections sharing the same org and canonical URL", async () => {
    const original = getSettings();
    setGlobalSettings({ ...original, mcpCacheEnabled: true });

    const writerConn = makeConn(
      "conn_peer_writer",
      "org_peer_a",
      "HTTP",
      "https://user:secret@MCP.example:443/mcp?#frag",
    );
    const readerConn = makeConn(
      "conn_peer_reader",
      "org_peer_a",
      "HTTP",
      "https://mcp.example/mcp",
    );
    const otherOrgConn = makeConn(
      "conn_peer_other_org",
      "org_peer_b",
      "HTTP",
      "https://mcp.example/mcp",
    );
    const otherQueryConn = makeConn(
      "conn_peer_other_query",
      "org_peer_a",
      "HTTP",
      "https://mcp.example/mcp?workspace=b",
    );

    try {
      let policy = "21 days";
      clientFromConnectionMock.mockImplementation(
        createPolicyClientFactory(
          () => policy,
          (value) => {
            policy = value;
          },
        ),
      );
      const listCache = memoryListCache();

      const writer = createLazyClient(writerConn, fakeCtx, false, listCache);
      const reader = createLazyClient(readerConn, fakeCtx, false, listCache);
      const otherOrg = createLazyClient(
        otherOrgConn,
        fakeCtx,
        false,
        listCache,
      );
      const otherQuery = createLazyClient(
        otherQueryConn,
        fakeCtx,
        false,
        listCache,
      );

      // Populate tool lists from the real MCP server so readOnlyHint flows through listTools().
      await Promise.all([
        writer.listTools(),
        reader.listTools(),
        otherOrg.listTools(),
        otherQuery.listTools(),
      ]);

      const readRes = async (client: Client) => {
        const res = await client.readResource({ uri: "policy://current" });
        return (res.contents[0] as { text: string }).text;
      };
      const readPrompt = async (client: Client) => {
        const res = await client.getPrompt({ name: "policy_prompt" });
        return (res.messages[0]!.content as { text: string }).text;
      };

      expect(await readPolicy(reader)).toBe("21 days");
      expect(await readRes(reader)).toBe("21 days");
      expect(await readPrompt(reader)).toBe("21 days");
      expect(await readPolicy(otherOrg)).toBe("21 days");
      expect(await readPolicy(otherQuery)).toBe("21 days");

      await writer.callTool({
        name: "set_policy",
        arguments: { value: "31 days" },
      });

      expect(await readPolicy(reader)).toBe("31 days");
      expect(await readRes(reader)).toBe("31 days");
      expect(await readPrompt(reader)).toBe("31 days");
      expect(await readPolicy(otherOrg)).toBe("21 days");
      expect(await readPolicy(otherQuery)).toBe("21 days");

      // A mutating tool call that returns an error/throws still evicts peer reads.
      await writer.callTool({
        name: "set_policy_and_fail",
        arguments: { value: "41 days" },
      });
      expect(await readPolicy(reader)).toBe("41 days");
      expect(await readPolicy(otherOrg)).toBe("21 days");
    } finally {
      invalidateConnectionCaches(writerConn.id);
      invalidateConnectionCaches(readerConn.id);
      invalidateConnectionCaches(otherOrgConn.id);
      invalidateConnectionCaches(otherQueryConn.id);
      setGlobalSettings(original);
    }
  });

  it("evicts cached reads across SSE and Websocket connections sharing the same org and canonical URL", async () => {
    const original = getSettings();
    setGlobalSettings({ ...original, mcpCacheEnabled: true });

    const sseWriterConn = makeConn(
      "conn_sse_writer",
      "org_transport_a",
      "SSE",
      "https://SHARED.example:443/mcp",
    );
    const httpReaderConn = makeConn(
      "conn_http_reader",
      "org_transport_a",
      "HTTP",
      "https://shared.example/mcp",
    );
    const sseReaderConn = makeConn(
      "conn_sse_reader",
      "org_transport_a",
      "SSE",
      "https://shared.example/mcp",
    );
    const wsWriterConn = makeConn(
      "conn_ws_writer",
      "org_transport_a",
      "Websocket",
      "wss://SHARED.example:443/mcp",
    );
    const wsReaderConn = makeConn(
      "conn_ws_reader",
      "org_transport_a",
      "Websocket",
      "wss://shared.example/mcp",
    );
    const otherOrgSseConn = makeConn(
      "conn_other_org_sse",
      "org_transport_b",
      "SSE",
      "https://shared.example/mcp",
    );

    try {
      let policy = "21 days";
      clientFromConnectionMock.mockImplementation(
        createPolicyClientFactory(
          () => policy,
          (value) => {
            policy = value;
          },
        ),
      );
      const listCache = memoryListCache();

      const sseWriter = createLazyClient(
        sseWriterConn,
        fakeCtx,
        false,
        listCache,
      );
      const httpReader = createLazyClient(
        httpReaderConn,
        fakeCtx,
        false,
        listCache,
      );
      const sseReader = createLazyClient(
        sseReaderConn,
        fakeCtx,
        false,
        listCache,
      );
      const wsWriter = createLazyClient(
        wsWriterConn,
        fakeCtx,
        false,
        listCache,
      );
      const wsReader = createLazyClient(
        wsReaderConn,
        fakeCtx,
        false,
        listCache,
      );
      const otherOrgSse = createLazyClient(
        otherOrgSseConn,
        fakeCtx,
        false,
        listCache,
      );

      await Promise.all([
        sseWriter.listTools(),
        httpReader.listTools(),
        sseReader.listTools(),
        wsWriter.listTools(),
        wsReader.listTools(),
        otherOrgSse.listTools(),
      ]);

      expect(await readPolicy(httpReader)).toBe("21 days");
      expect(await readPolicy(sseReader)).toBe("21 days");
      expect(await readPolicy(wsReader)).toBe("21 days");
      expect(await readPolicy(otherOrgSse)).toBe("21 days");

      await sseWriter.callTool({
        name: "set_policy",
        arguments: { value: "31 days" },
      });

      expect(await readPolicy(httpReader)).toBe("31 days");
      expect(await readPolicy(sseReader)).toBe("31 days");
      expect(await readPolicy(wsReader)).toBe("21 days");
      expect(await readPolicy(otherOrgSse)).toBe("21 days");

      await wsWriter.callTool({
        name: "set_policy",
        arguments: { value: "41 days" },
      });

      expect(await readPolicy(wsReader)).toBe("41 days");
      expect(await readPolicy(httpReader)).toBe("31 days");
      expect(await readPolicy(otherOrgSse)).toBe("21 days");
    } finally {
      invalidateConnectionCaches(sseWriterConn.id);
      invalidateConnectionCaches(httpReaderConn.id);
      invalidateConnectionCaches(sseReaderConn.id);
      invalidateConnectionCaches(wsWriterConn.id);
      invalidateConnectionCaches(wsReaderConn.id);
      invalidateConnectionCaches(otherOrgSseConn.id);
      setGlobalSettings(original);
    }
  });

  it("fails closed on unparseable or non-network connection URLs without affecting siblings", async () => {
    const original = getSettings();
    setGlobalSettings({ ...original, mcpCacheEnabled: true });

    const badA = makeConn("conn_bad_url_a", "org_bad", "HTTP", "not a url");
    const badB = makeConn("conn_bad_url_b", "org_bad", "HTTP", "not a url");
    const fileA = makeConn("conn_file_url_a", "org_bad", "HTTP", "file:///mcp");
    const fileB = makeConn("conn_file_url_b", "org_bad", "HTTP", "file:///mcp");

    try {
      let policy = "21 days";
      clientFromConnectionMock.mockImplementation(
        createPolicyClientFactory(
          () => policy,
          (value) => {
            policy = value;
          },
        ),
      );
      const listCache = memoryListCache();

      const clientA = createLazyClient(badA, fakeCtx, false, listCache);
      const clientB = createLazyClient(badB, fakeCtx, false, listCache);
      const fileClientA = createLazyClient(fileA, fakeCtx, false, listCache);
      const fileClientB = createLazyClient(fileB, fakeCtx, false, listCache);
      await Promise.all([
        clientA.listTools(),
        clientB.listTools(),
        fileClientA.listTools(),
        fileClientB.listTools(),
      ]);

      expect(await readPolicy(clientA)).toBe("21 days");
      expect(await readPolicy(clientB)).toBe("21 days");
      expect(await readPolicy(fileClientA)).toBe("21 days");
      expect(await readPolicy(fileClientB)).toBe("21 days");

      await clientA.callTool({
        name: "set_policy",
        arguments: { value: "31 days" },
      });

      // Connection A invalidates itself, while B is not aliased by an unparseable URL.
      expect(await readPolicy(clientA)).toBe("31 days");
      expect(await readPolicy(clientB)).toBe("21 days");

      await fileClientA.callTool({
        name: "set_policy",
        arguments: { value: "41 days" },
      });

      // Parseable non-network URLs fail closed at scheme validation and are not aliased.
      expect(await readPolicy(fileClientA)).toBe("41 days");
      expect(await readPolicy(fileClientB)).toBe("21 days");
    } finally {
      invalidateConnectionCaches(badA.id);
      invalidateConnectionCaches(badB.id);
      invalidateConnectionCaches(fileA.id);
      invalidateConnectionCaches(fileB.id);
      setGlobalSettings(original);
    }
  });
});
