import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  useQuery,
  useSuspenseQuery,
  type UseQueryOptions,
  type UseQueryResult,
  type UseSuspenseQueryOptions,
  type UseSuspenseQueryResult,
} from "@tanstack/react-query";
import type {
  CallToolResult,
  ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";
import { KEYS } from "@/lib/query-keys";

export interface UseMcpToolsListOptions
  extends Omit<
    UseSuspenseQueryOptions<ListToolsResult, Error>,
    "queryKey" | "queryFn"
  > {
  /** The MCP client from useMCPClient */
  client: Client;
}

/**
 * Suspense hook to list tools from an MCP client.
 * Must be used within a Suspense boundary.
 */
export function useMCPToolsList({
  client,
  ...queryOptions
}: UseMcpToolsListOptions): UseSuspenseQueryResult<ListToolsResult, Error> {
  return useSuspenseQuery<ListToolsResult, Error>({
    ...queryOptions,
    queryKey: KEYS.mcpToolsList(client),
    queryFn: async () => {
      return await client.listTools();
    },
    staleTime: queryOptions.staleTime ?? 30000,
    retry: false,
  });
}

export interface UseMcpToolsListQueryOptions
  extends Omit<
    UseQueryOptions<ListToolsResult, Error>,
    "queryKey" | "queryFn"
  > {
  /** The MCP client from useMCPClient */
  client: Client;
}

/**
 * Non-suspense hook to list tools from an MCP client.
 */
export function useMCPToolsListQuery({
  client,
  ...queryOptions
}: UseMcpToolsListQueryOptions): UseQueryResult<ListToolsResult, Error> {
  return useQuery<ListToolsResult, Error>({
    ...queryOptions,
    queryKey: KEYS.mcpToolsList(client),
    queryFn: async () => {
      return await client.listTools();
    },
    staleTime: queryOptions.staleTime ?? 30000,
    retry: false,
  });
}

export interface UseMcpToolCallOptions<TData = CallToolResult>
  extends Omit<
    UseSuspenseQueryOptions<CallToolResult, Error, TData>,
    "queryKey" | "queryFn"
  > {
  /** The MCP client from useMCPClient */
  client: Client;
  /** Tool name to call */
  toolName: string;
  /** Tool arguments */
  toolArguments?: Record<string, unknown>;
}

/**
 * Suspense hook to call a tool on an MCP client.
 * Must be used within a Suspense boundary.
 *
 * @template TData - The type of data returned (after optional select transformation)
 */
export function useMCPToolCall<TData = CallToolResult>({
  client,
  toolName,
  toolArguments,
  ...queryOptions
}: UseMcpToolCallOptions<TData>): UseSuspenseQueryResult<TData, Error> {
  return useSuspenseQuery<CallToolResult, Error, TData>({
    ...queryOptions,
    ...toolCallQuery(client, toolName, toolArguments),
    staleTime: queryOptions.staleTime ?? 30000,
  });
}

/**
 * Non-suspense `useMCPToolCall` (same cache entry): `data` is undefined until
 * the call answers, so the caller can render meanwhile — an MCP app view boots
 * its iframe and gets the result when it lands.
 */
export function useMCPToolCallQuery({
  client,
  toolName,
  toolArguments,
}: Pick<
  UseMcpToolCallOptions,
  "client" | "toolName" | "toolArguments"
>): UseQueryResult<CallToolResult, Error> {
  return useQuery<CallToolResult, Error>({
    ...toolCallQuery(client, toolName, toolArguments),
    staleTime: 30000,
  });
}

function toolCallQuery(
  client: Client,
  toolName: string,
  toolArguments: Record<string, unknown> | undefined,
) {
  return {
    queryKey: KEYS.mcpToolCall(
      client,
      toolName,
      JSON.stringify(toolArguments ?? {}),
    ),
    queryFn: async () =>
      (await client.callTool({
        name: toolName,
        arguments: toolArguments,
      })) as CallToolResult,
    retry: false,
  };
}
