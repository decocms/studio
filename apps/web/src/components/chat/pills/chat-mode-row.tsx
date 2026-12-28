import type { ReactNode } from "react";
import type { VirtualMCPEntity } from "@decocms/shared/sdk/types";
import { useOptionalChatStream, useOptionalChatTask } from "../context";
import { BranchPill } from "./branch-pill";
import type { ProjectDraft } from "../../thread/repository/use-project-drafts";
import { useBaseBranch } from "../../thread/repository/use-version-gate";
import {
  getActiveRepository,
  hasRepoCredential,
  repoTargetKey,
  repoToolTarget,
} from "@/lib/repository-binding";
import { useProjectContext } from "@/sdk";
import {
  defaultThreadRuntime,
  pullRequestDraftsCapability,
  type ThreadRuntime,
} from "@decocms/shared/thread/session-runtime";
import { useSessionRuntime } from "@/hooks/use-session-runtime";
import { useBlocksV8Project } from "@/hooks/use-blocks-v8-project";
import { authClient } from "@/lib/auth-client";
import { branchUserLabel } from "@decocms/shared/branch-name";
import type { DraftKind } from "@/lib/draft-kind";
import { useViewDraftKind } from "@/hooks/use-view-draft-kind";

interface PureProps {
  branchPill: ReactNode;
}

/**
 * Pure layout — used by tests. Renders the branch pill (when present) in the
 * parent flex flow. Returns null when there is nothing to show.

 */
export function ChatModeRowPure({ branchPill }: PureProps) {
  if (!branchPill) return null;
  return <>{branchPill}</>;
}

export type BranchPickAction =
  | { kind: "switch" }
  | { kind: "new-chat"; runtime?: ThreadRuntime };

/** A chat's runtime is immutable, so a draft from another runtime opens in a
 *  new chat: switching a coding chat onto a CMS draft would stamp it `sandbox`.
 *  On v8, content drafts always open in CMS. Elsewhere the CMS chat takes the
 *  project default, never an explicit `cms`, which the server honors even
 *  where the project can no longer serve one; a project that can't serve CMS
 *  keeps the coding chat. */
export function branchPickAction(input: {
  locked: boolean;
  /** `null` while unresolved: may still be a CMS chat. */
  sessionRuntime: ThreadRuntime | null;
  /** Runtime a new chat on this project is stamped with. */
  projectRuntime: ThreadRuntime;
  draftRuntime?: ThreadRuntime;
  /** The chat is already on this draft. */
  current?: boolean;
  /** The v8 flag: content pointers must open in CMS, not as Git branches. */
  contentOnly?: boolean;
}): BranchPickAction {
  const { locked, sessionRuntime, projectRuntime, draftRuntime, current } =
    input;
  if (input.contentOnly && draftRuntime === "cms") {
    return sessionRuntime === "cms" && !locked
      ? { kind: "switch" }
      : { kind: "new-chat", runtime: "cms" };
  }
  if (draftRuntime === "sandbox" && sessionRuntime !== "sandbox")
    return { kind: "new-chat", runtime: "sandbox" };
  if (
    draftRuntime === "cms" &&
    sessionRuntime === "sandbox" &&
    projectRuntime === "cms" &&
    !current
  )
    return { kind: "new-chat" };
  if (!locked) return { kind: "switch" };
  return sessionRuntime === "sandbox"
    ? { kind: "new-chat", runtime: "sandbox" }
    : { kind: "new-chat" };
}

interface SmartProps {
  virtualMcp: VirtualMCPEntity | null | undefined;
  currentBranch: string | null;
}

/**
 * Smart wrapper. Renders the BranchPill for agents imported from GitHub —
 * `metadata.repository` exists AND has an attached `connectionId` (an
 * authenticated user repo, not a public-template clone). Start Website agents
 * populate `metadata.repository.url` for the template but leave `connectionId`
 * unset; branches aren't meaningful there.
 *
 * Locked flag is derived from `useOptionalChatStream().messages.length > 0`.
 */
export function ChatModeRow({ virtualMcp, currentBranch }: SmartProps) {
  const stream = useOptionalChatStream();
  const taskCtx = useOptionalChatTask();
  const locked =
    (stream?.messages ?? []).length > 0 || (taskCtx?.isThreadLocked ?? false);
  const setCurrentTaskBranch = taskCtx?.setCurrentTaskBranch;
  const createTask = taskCtx?.createTask;
  /** The view's drafts: Blog's own Blog drafts, else the site's. */
  const draftKind: DraftKind = useViewDraftKind() === "blog" ? "blog" : "site";
  const sessionState = useSessionRuntime(virtualMcp?.id);
  const sessionRuntime = sessionState.runtime;
  /** A new branch only lands in CMS through a NEW (unstamped) thread: the
   *  runtime is per-thread and immutable, so a coding session on a CMS-default
   *  project has to start one rather than switch in place. */
  const projectRuntime = defaultThreadRuntime(virtualMcp?.metadata);
  const createBranchAsCms =
    projectRuntime === "cms" && sessionRuntime === "sandbox";

  const repository = getActiveRepository(virtualMcp);
  const repoTarget = repoToolTarget(repository);

  const { data: session } = authClient.useSession();
  const userLabel = branchUserLabel(session?.user);
  const userId = session?.user?.id ?? "";
  const { org } = useProjectContext();

  // Production branch shown as "Produção"; one shared source with the gate.
  const baseBranch = useBaseBranch(virtualMcp, currentBranch);
  // The Localhost item is for Blocks v8 projects (their switch); v7 keeps
  // main's Advanced → Local.
  const v8 = useBlocksV8Project(virtualMcp?.id);
  // A CMS session on a Blocks v8 project edits a hosted draft even on the base
  // branch: the switcher shows it as that draft, not as "Production". v7 (and
  // a coding session) keeps main's labels.
  const baseIsDraft = v8 && sessionRuntime === "cms";

  const onChange = (next: string, draft?: Pick<ProjectDraft, "runtime">) => {
    const action = branchPickAction({
      locked,
      sessionRuntime: sessionState.resolved ? sessionRuntime : null,
      projectRuntime,
      // A draft without a stamp predates it, so it was made in the default.
      draftRuntime: draft && (draft.runtime ?? projectRuntime),
      current: next === currentBranch,
      contentOnly: v8,
    });
    if (action.kind === "new-chat" && createTask) {
      createTask({
        branch: next,
        ...(action.runtime ? { runtime: action.runtime } : {}),
      });
    } else if (setCurrentTaskBranch) {
      void setCurrentTaskBranch(next);
    }
  };
  // Locked or CMS→sandbox: branch off into a fresh thread, don't re-point.
  const onCreateBranch = (next: string) => {
    if ((locked || createBranchAsCms) && createTask)
      createTask({ branch: next });
    else if (setCurrentTaskBranch) void setCurrentTaskBranch(next);
  };
  // Adopting a branch/PR opens a sandbox coding session on its code.
  const onAdoptBranch = createTask
    ? (next: string) => createTask({ runtime: "sandbox", branch: next })
    : undefined;
  const pullRequestDrafts = pullRequestDraftsCapability(virtualMcp?.metadata);
  const onOpenPullRequestDraft =
    pullRequestDrafts && createTask
      ? (next: string) => {
          if (
            sessionState.resolved &&
            sessionRuntime === "cms" &&
            !locked &&
            setCurrentTaskBranch
          ) {
            void setCurrentTaskBranch(next);
          } else {
            createTask({ runtime: "cms", branch: next });
          }
        }
      : undefined;

  const branchPill =
    repository && hasRepoCredential(repoTarget) ? (
      <BranchPill
        // Remount per repo so the previous project's switcher state can't leak.
        key={`${repoTargetKey(repoTarget)}:${repository.owner}/${repository.name}`}
        userLabel={userLabel}
        virtualMcpId={virtualMcp?.id ?? ""}
        isV8={v8}
        value={currentBranch}
        baseBranch={baseBranch}
        baseIsDraft={baseIsDraft}
        orgId={org.id}
        orgSlug={org.slug}
        userId={userId}
        target={repoTarget}
        owner={repository.owner}
        repo={repository.name}
        sandboxMap={virtualMcp?.metadata?.sandboxMap}
        onChange={onChange}
        onCreateBranch={onCreateBranch}
        onAdoptBranch={onAdoptBranch}
        onOpenPullRequestDraft={onOpenPullRequestDraft}
        locked={locked}
        placement="chat"
        draftKind={draftKind}
      />
    ) : null;

  return <ChatModeRowPure branchPill={branchPill} />;
}
