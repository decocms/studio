import { useSearch } from "@tanstack/react-router";
import { useBlocksV8Project } from "@/hooks/use-blocks-v8-project";
import { useActivePanelSegment } from "@/hooks/use-destination-route";
import { useFeature } from "@/hooks/use-entitlements";
import { useProjectContext } from "@/sdk";
import { useDecofile } from "./use-decofile";
import { useLiveMeta } from "./use-live-meta";

/**
 * Reads a Blocks v7 draft's content and schema as soon as its session is open.
 * The Site Editor mounts later, once its code, the plan and the production
 * check are in; it runs these same two queries, so it finds them under way.
 */
export function ReadContentAhead({
  virtualMcpId,
  branch,
  threadId,
}: {
  virtualMcpId: string;
  branch: string;
  threadId: string | null;
}) {
  const { org } = useProjectContext();
  const view = useActivePanelSegment();
  const { mainpanel } = useSearch({ strict: false });
  const blocksV8 = useBlocksV8Project(virtualMcpId);
  const hasCms = useFeature("cms");
  const opensContent =
    (view === "site-editor" || view === "content") && mainpanel !== false;
  const params =
    opensContent && !blocksV8 && hasCms
      ? { orgSlug: org.slug, virtualMcpId, branch, threadId }
      : null;
  useDecofile(params);
  useLiveMeta(params);
  return null;
}
