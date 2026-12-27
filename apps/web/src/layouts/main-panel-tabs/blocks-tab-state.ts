import type { LifecycleState } from "@decocms/sandbox/shared";

type QueryStatus = "pending" | "error" | "success";

export interface BlocksQueryState {
  status: QueryStatus;
  hasData: boolean;
  errorStatus?: number;
}

/** Extract the numeric `.status` a read fallback tags onto its thrown Error. */
function errorStatus(error: unknown): number | undefined {
  if (
    error instanceof Error &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return error.status;
  }
  return undefined;
}

/** Map a `useQuery` result to the shape `resolveBlocksTabState` consumes. */
export function toBlocksQueryState(query: {
  status: QueryStatus;
  data: unknown;
  error: unknown;
}): BlocksQueryState {
  return {
    status: query.status,
    hasData: query.data !== undefined,
    errorStatus: errorStatus(query.error),
  };
}

/** The content API's answer when no connected account can read the repository. */
const REPOSITORY_UNREADABLE = 424;

/** Whether a read failed because no connected account can read the repository. */
export function isRepositoryUnreadable(error: unknown): boolean {
  return errorStatus(error) === REPOSITORY_UNREADABLE;
}

/**
 * Why the content could not be read, for a read no sandbox will retry:
 * - `repository`: no connected account can read the repository. Retrying gets
 *   the same answer until someone connects one.
 * - `framework-missing`: the branch has no blocks and no committed schema, and
 *   no running site served one either. Both are needed: a Fresh site never
 *   commits its schema, and a new Blocks site may have no blocks yet.
 * - `data`: anything else, so possibly transient.
 */
export function contentReadFailure(input: {
  decofile: BlocksQueryState;
  meta: BlocksQueryState;
  decofileEmpty: boolean;
}): "repository" | "framework-missing" | "data" | null {
  const failed = [input.decofile, input.meta].filter(
    (query) => query.status === "error" && !query.hasData,
  );
  if (failed.length === 0) return null;
  if (failed.some((query) => query.errorStatus === REPOSITORY_UNREADABLE)) {
    return "repository";
  }
  return input.decofileEmpty && input.meta.errorStatus === 404
    ? "framework-missing"
    : "data";
}

/** The decofile was read, and the branch has no block at all. */
export function isDecofileEmpty(
  decofile: Record<string, unknown> | null | undefined,
): boolean {
  return !!decofile && Object.keys(decofile).length === 0;
}

export interface BlocksTabStateInput {
  lifecyclePhase: LifecycleState["phase"];
  decofile: BlocksQueryState;
  meta: BlocksQueryState;
  hasEditableContent: boolean;
  /** See {@link isDecofileEmpty}. */
  decofileEmpty?: boolean;
  /** Sandbox-less Fast Preview: content comes from the decofile API (GitHub),
   *  not a sandbox — the lifecycle phase stays "idle" forever and must not
   *  gate the panel. Data readiness alone decides. */
  fastPreviewActive?: boolean;
  /** Fast Preview's reads come from a sandbox that is still coming up (a
   *  Blocks v8 project in a sandbox session): a failed read is loading. */
  sandboxWarming?: boolean;
}

export type BlocksTabState =
  | { kind: "loading" }
  | { kind: "content" }
  /**
   * Nothing to edit. Two very different causes, hence the discriminator:
   * - `framework-missing`: the decofile/meta reads 404'd, i.e. this repo does
   *   not use the deco framework for sites at all (Studio itself, any plain app
   *   repo previewed on a coding agent).
   * - `no-content`: it IS a deco site, its decofile just has no pages /
   *   redirects / global sections / apps yet — so page-creation affordances must
   *   stay reachable.
   */
  | { kind: "empty"; reason: "framework-missing" | "no-content" }
  | { kind: "error"; source: "sandbox" | "data" | "repository" };

type PhaseClass =
  /** Setup failed for good — surface a sandbox error card. */
  | "terminal-error"
  /** Daemon not serving reads yet (no clone / no daemon) — show loading. */
  | "booting"
  /**
   * Daemon reachable AND repo cloned, so the committed `.deco/*.gen.json`
   * snapshot is readable — even before the dev server reaches `running`. This
   * is what lets Blocks open during boot (mirroring Content, which renders as
   * soon as the sandbox handle exists). `crashed` (dev server died, daemon
   * alive) is here too: the snapshot stays editable, only the live preview is
   * broken until the dev server is back.
   */
  | "snapshot-readable";

// Exhaustive over `LifecycleState["phase"]`: the switch has no `default`, so
// adding a phase to the union is a compile error here rather than a silent
// fall-through to the wrong state.
function classifyPhase(phase: LifecycleState["phase"]): PhaseClass {
  switch (phase) {
    case "clone-failed":
    case "install-failed":
    case "start-failed":
      return "terminal-error";
    case "idle":
    case "cloning":
      return "booting";
    case "checking-out":
    case "installing":
    case "starting":
    case "running":
    case "crashed":
      return "snapshot-readable";
  }
}

export function resolveBlocksTabState(
  input: BlocksTabStateInput,
): BlocksTabState {
  if (input.fastPreviewActive) {
    // No sandbox: a failed decofile/meta read is real (no lifecycle
    // transition is coming to re-invalidate it). The protocol over a
    // sandbox's working tree reads through that sandbox, which may be booting.
    const failure = contentReadFailure({
      decofile: input.decofile,
      meta: input.meta,
      decofileEmpty: input.decofileEmpty === true,
    });
    if (failure) {
      if (input.sandboxWarming) return { kind: "loading" };
      return failure === "framework-missing"
        ? { kind: "empty", reason: failure }
        : { kind: "error", source: failure };
    }
    if (!input.decofile.hasData || !input.meta.hasData) {
      return { kind: "loading" };
    }
    return input.hasEditableContent
      ? { kind: "content" }
      : { kind: "empty", reason: "no-content" };
  }

  const phaseClass = classifyPhase(input.lifecyclePhase);
  if (phaseClass === "terminal-error")
    return { kind: "error", source: "sandbox" };
  if (phaseClass === "booting") return { kind: "loading" };

  const readFailed =
    (input.decofile.status === "error" && !input.decofile.hasData) ||
    (input.meta.status === "error" && !input.meta.hasData);

  // Mid-checkout the working tree is between two branches, so an absent
  // `.deco/*` says nothing about the branch being switched TO.
  if (readFailed && input.lifecyclePhase === "checking-out") {
    return { kind: "loading" };
  }

  const blocksFrameworkMissing = [input.decofile, input.meta].some(
    (query) =>
      query.status === "error" && !query.hasData && query.errorStatus === 404,
  );
  if (blocksFrameworkMissing) {
    return { kind: "empty", reason: "framework-missing" };
  }

  if (readFailed) {
    // Not a 404, so absence is unproven (see `decofileErrorStatus` for what
    // does prove it): the read reached neither the dev server nor the daemon.
    // Treat it as loading instead of a hard data error: the
    // `→running` lifecycle transition re-invalidates both queries and resolves
    // content/empty authoritatively. Only surface the error once the dev
    // server has settled (running/crashed), where the failure is real.
    const devSettled =
      input.lifecyclePhase === "running" || input.lifecyclePhase === "crashed";
    return devSettled ? { kind: "error", source: "data" } : { kind: "loading" };
  }

  if (!input.decofile.hasData || !input.meta.hasData) {
    return { kind: "loading" };
  }

  return input.hasEditableContent
    ? { kind: "content" }
    : { kind: "empty", reason: "no-content" };
}
