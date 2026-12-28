import { useSearch } from "@tanstack/react-router";
import { Suspense } from "react";
import { useSandboxLifecycle } from "@/components/sandbox/hooks/sandbox-lifecycle-context";
import { useBlocksV8Project } from "@/hooks/use-blocks-v8-project";
import { useActivePanelSegment } from "@/hooks/use-destination-route";
import { useFeature } from "@/hooks/use-entitlements";
import { useProjectContext } from "@/sdk";
import { useDecofile } from "./use-decofile";
import { useLiveMeta } from "./use-live-meta";

interface Draft {
  virtualMcpId: string;
  branch: string;
  threadId: string | null;
}

/**
 * Reads a Blocks v7 draft's content and schema as soon as its session is open.
 * The Site Editor mounts later, once its code, the plan and the production
 * check are in; it runs these same two queries, so it finds them under way.
 */
export function ReadContentAhead(draft: Draft) {
  const view = useActivePanelSegment();
  const { mainpanel } = useSearch({ strict: false });
  const blocksV8 = useBlocksV8Project(draft.virtualMcpId);
  const hasCms = useFeature("cms");
  const opensContent =
    (view === "site-editor" || view === "content") && mainpanel !== false;
  if (!opensContent || blocksV8 || !hasCms) return null;
  return (
    // Its own boundary: the one above holds the whole chat.
    <Suspense fallback={null}>
      <DraftReads {...draft} />
    </Suspense>
  );
}

function DraftReads(draft: Draft) {
  const { org } = useProjectContext();
  // Null in a CMS session, unless the chat beside it runs a sandbox: the
  // editor's schema query is named after that one then.
  const { previewUrl } = useSandboxLifecycle();
  const params = { orgSlug: org.slug, ...draft };
  useDecofile(params);
  useLiveMeta({ ...params, previewUrl });
  return null;
}
