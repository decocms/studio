import { SELF_MCP_ALIAS_ID, useMCPClient, useProjectContext } from "@/sdk";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { KEYS } from "@/lib/query-keys";

export interface ApiKey {
  id: string;
  name: string;
  userId: string;
  permissions: Record<string, string[]>;
  expiresAt?: string | null;
  createdAt: string;
}

export interface CreatedApiKey extends ApiKey {
  key: string;
}

interface ToolEnvelope<T> {
  structuredContent?: T;
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
}

/** The most keys API_KEY_LIST returns per call. */
const API_KEY_PAGE_LIMIT = 200;

function unwrap<T>(result: ToolEnvelope<T>, fallbackMessage: string): T {
  if (result?.isError) {
    throw new Error(result.content?.[0]?.text ?? fallbackMessage);
  }
  if (!result.structuredContent) {
    throw new Error(fallbackMessage);
  }
  return result.structuredContent;
}

export function useApiKeysList(options?: {
  /** Skip the request entirely — for callers that may lack `api-keys:manage`. */
  enabled?: boolean;
}): UseQueryResult<ApiKey[]> {
  const { org } = useProjectContext();
  const client = useMCPClient({
    connectionId: SELF_MCP_ALIAS_ID,
    orgId: org.id,
    orgSlug: org.slug,
  });

  return useQuery({
    queryKey: KEYS.apiKeysList(org.id),
    queryFn: async () => {
      // API_KEY_LIST is paged; Settings and the home banner need every key.
      const keys: ApiKey[] = [];
      let cursor: string | null = null;
      do {
        const result = (await client.callTool({
          name: "API_KEY_LIST",
          arguments: { limit: API_KEY_PAGE_LIMIT, cursor },
        })) as ToolEnvelope<{ items: ApiKey[]; next_cursor: string | null }>;
        const page = unwrap(result, "Failed to list API keys");
        keys.push(...page.items);
        cursor = page.next_cursor;
      } while (cursor);
      return keys;
    },
    staleTime: 30_000,
    enabled: options?.enabled ?? true,
  });
}

export function useCreateApiKey(): UseMutationResult<
  CreatedApiKey,
  Error,
  {
    name: string;
    permissions: Record<string, string[]>;
    expiresIn?: number | null;
  }
> {
  const { org } = useProjectContext();
  const client = useMCPClient({
    connectionId: SELF_MCP_ALIAS_ID,
    orgId: org.id,
    orgSlug: org.slug,
  });
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input) => {
      const result = (await client.callTool({
        name: "API_KEY_CREATE",
        arguments: input,
      })) as ToolEnvelope<CreatedApiKey>;
      return unwrap(result, "Failed to create API key");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: KEYS.apiKeysList(org.id) });
    },
  });
}

export function useDeleteApiKey(): UseMutationResult<
  { success: boolean; keyId: string },
  Error,
  string
> {
  const { org } = useProjectContext();
  const client = useMCPClient({
    connectionId: SELF_MCP_ALIAS_ID,
    orgId: org.id,
    orgSlug: org.slug,
  });
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (keyId) => {
      const result = (await client.callTool({
        name: "API_KEY_DELETE",
        arguments: { keyId },
      })) as ToolEnvelope<{ success: boolean; keyId: string }>;
      return unwrap(result, "Failed to delete API key");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: KEYS.apiKeysList(org.id) });
    },
  });
}
