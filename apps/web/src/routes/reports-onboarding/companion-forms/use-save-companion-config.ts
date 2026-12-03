import { KEYS } from "@/lib/query-keys";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  unwrapToolResult,
  type CompanionCardModel,
} from "../companions-core.ts";

/** The state a save writes: the stored one with `values` over it, less the `remove` keys. */
export function companionStateToSave(
  stored: Record<string, unknown> | null,
  values: Record<string, unknown>,
  remove: readonly string[] = [],
): Record<string, unknown> {
  const state = { ...(stored ?? {}), ...values };
  for (const key of remove) delete state[key];
  return state;
}

export function useSaveCompanionConfig({
  card,
  selfClient,
  org,
  onDone,
  onError,
  createConnection,
  onSaved,
}: {
  card: CompanionCardModel;
  selfClient: Client;
  org: { id: string };
  onDone: () => void;
  onError?: (error: Error) => void;
  /**
   * The connection to save to when the card names none, made at that moment.
   * The reports flow links one before a form opens and passes nothing; a form
   * opened with no connection yet creates it on its first save.
   */
  createConnection?: () => Promise<string>;
  /** After a save landed, before `onDone`: what else has to refresh. */
  onSaved?: () => void | Promise<void>;
}) {
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: async ({
      values,
      connectionToken,
      remove,
    }: {
      values: Record<string, unknown>;
      connectionToken?: string;
      remove?: readonly string[];
    }) => {
      const data: Record<string, unknown> = {
        configuration_state: companionStateToSave(
          card.configurationState,
          values,
          remove,
        ),
      };
      // undefined ⇒ keep the stored connection_token.
      if (connectionToken !== undefined) {
        data.connection_token = connectionToken;
      }
      const result = await selfClient.callTool({
        name: "COLLECTION_CONNECTIONS_UPDATE",
        arguments: {
          id:
            card.linkedConnectionId ||
            card.candidateConnectionId ||
            (await createConnection?.()),
          data,
        },
      });
      // A refused save comes back as a result, not a throw.
      unwrapToolResult(result);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: KEYS.reportsCompanionConnectionsPrefix(org.id),
      });
      await onSaved?.();
      onDone();
    },
    onError: (error: Error) => {
      onError?.(error);
    },
  });

  const save = (
    values: Record<string, unknown>,
    opts?: {
      connectionToken?: string;
      /** State keys the save drops, stored values included. */
      remove?: readonly string[];
    },
  ) =>
    mutation.mutate({
      values,
      connectionToken: opts?.connectionToken,
      remove: opts?.remove,
    });

  return { save, isPending: mutation.isPending, error: mutation.error };
}
