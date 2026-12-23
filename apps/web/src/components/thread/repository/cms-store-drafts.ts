/**
 * The hosted CMS's own drafts (its `drafts` table), which the version switcher
 * lists after the project's named ones: made with `deco push --draft`, a site
 * token or an agent.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { cmsRequest, cmsSiteOf } from "@/cms/cms-api";
import { KEYS } from "@/lib/query-keys";
import { useProjectContext, useVirtualMCP } from "@/sdk";

/** The label after a store draft's name: how it was made. */
export function storeDraftVia(via: string): string {
  switch (via) {
    case "cli":
      return "CLI";
    case "token":
      return "API";
    case "studio-agent":
      return "Studio";
    case "editor":
      return "Editor";
    default:
      return via;
  }
}

/** Discards one of the project's site drafts, then reads the list again. */
export function useDiscardStoreDraft(virtualMcpId: string) {
  const { org } = useProjectContext();
  const site = cmsSiteOf(useVirtualMCP(virtualMcpId)?.metadata);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (name: string) => {
      if (!site) throw new Error("This project has no hosted CMS site");
      await discardStoreDraft(site, name);
    },
    onSettled: (_data, _error, name) => {
      for (const queryKey of [
        KEYS.projectDraft(org.id, virtualMcpId, name),
        KEYS.projectDraftPagesAll(org.id, virtualMcpId),
      ]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });
}

/**
 * Discards a CMS draft (`DELETE /api/cms/:site/drafts/:name`): its row and its
 * unpublished changes, as `deco drafts discard` does. Published content is
 * untouched.
 */
async function discardStoreDraft(site: string, name: string): Promise<void> {
  await cmsRequest<{ discarded?: boolean }>(
    site,
    `drafts/${encodeURIComponent(name)}`,
    {
      method: "DELETE",
    },
  );
}
