import {
  RUN_CLASS_METADATA_KEY,
  type RunClass,
} from "@/dispatch-queue/run-priority";
import { ForbiddenError } from "@/core/access-control";
import type { StudioContext } from "@/core/studio-context";
import type { TaskBoardItem } from "@/storage/types";
import { resolveTaskRunModel, taskRunHarness } from "./task-run-harness";
import { enqueueThreadRun } from "@/dispatch-queue";
import { PartEmitter } from "@/api/routes/decopilot/part-emitter";
import { getDecopilotId } from "@decocms/shared/sdk";
import { threadBranch } from "@/tools/sandbox/thread-repo";
import {
  MODEL_CLASS_METADATA_KEY,
  TASK_RUN_INSTRUCTIONS_KEY,
  type ClaudeCodeModelClass,
} from "@/harnesses/claude-code-env";
import type { TaskRepo } from "./claude-code-task-run";
import {
  assertAiBudget,
  FeatureNotInPlanError,
  orgHasFeature,
} from "@/core/plan-feature-gate";
import { emitTaskBoardUpdated } from "./run-reactions";

/** A demo org's frozen card is a picture of past work: nothing runs on it. */
export async function assertNotFrozenDemoCard(
  ctx: StudioContext,
  task: TaskBoardItem,
): Promise<void> {
  const frozen = await ctx.storage.demoBoard.frozenItemIds(task.organizationId);
  if (frozen.has(task.id)) {
    throw new ForbiddenError(
      "This card is frozen for the demo board, so no agent runs on it.",
    );
  }
}

/**
 * The system text one run appends to its agent's instructions: the caller's
 * own (how this run works) then the board's rules for its lane. Appended, never
 * `agent.instructions`, which would replace the org agent's own (`??` in
 * `resolveAgentInstructions`).
 */
export function withBoardPrompt(
  system: string | undefined,
  boardPrompt: string | undefined,
): string | undefined {
  return [system, boardPrompt].filter(Boolean).join("\n\n") || undefined;
}

/**
 * Broadcast a task whose fresh run thread was just linked, so open boards and
 * task panels show the new run without a manual refresh.
 *
 * The other emit sites all ride a LANE change, and a re-run has none left:
 * `TASK_BOARD_ITEM_RERUN` moves the card to In Progress itself before the run is
 * queued, and nothing moves it when the run starts — leaving every client on
 * the pre-enqueue item, whose only run is the superseded one. This is also the emit that wins the race the other
 * way: the rerun tool's own broadcast is written before this link exists, so an
 * SSE push arriving after the mutation's refetch would otherwise overwrite the
 * fresh list with a thread-less snapshot.
 *
 * Best-effort — a broadcast must never fail a dispatch. The hidden Jira anchor
 * is skipped: no board renders it.
 */
async function emitRunLinked(
  ctx: { storage: Pick<StudioContext["storage"], "taskBoard"> },
  taskId: string,
  organizationId: string,
): Promise<void> {
  try {
    const item = await ctx.storage.taskBoard.getById(taskId, organizationId);
    if (item && item.source !== "jira") {
      emitTaskBoardUpdated(organizationId, item);
    }
  } catch (err) {
    console.error("[task-board] run-link broadcast failed", err);
  }
}

/** The member a card's run acts as: its chat is theirs, and their role limits
 *  what it reaches. */
export function memberRunActsAs(
  task: Pick<TaskBoardItem, "assignedBy" | "createdBy">,
): string {
  return task.assignedBy ?? task.createdBy;
}

/**
 * The single home for the "run the org's agent on a task" plumbing, shared by
 * the Super Agent and the reviewer enqueues (which used to duplicate it): create
 * a fresh thread, link it to the task, persist the seed user turn BEFORE
 * dispatch, then enqueue the run on the durable thread-gate queue. Callers vary
 * only the title, prompt, and temperature. Returns the run thread's id so the
 * caller can record follow-up activity / broadcast against it.
 */
export async function enqueueAgentRunForTask(
  ctx: StudioContext,
  task: TaskBoardItem,
  opts: {
    title: string;
    /** The user turn the thread shows: the task itself. */
    prompt: string;
    /** How this run works — rides in the system prompt, out of the thread. */
    system?: string;
    temperature: number;
    /**
     * The lane whose rules this run follows, beside the org-wide ones. By role,
     * not by where the card sits: the implementer follows In Progress's and
     * the reviewer In Review's. Null for the org-wide rules alone.
     */
    rulesColumn: string | null;
    /**
     * Repo to bind to the run's thread BEFORE dispatch, so the pod boots with
     * the checkout already in it. Omitted when the org has several repos (or
     * none): that run gets its own repo-less sandbox on the bare
     * `thread:<id>` key and clones into it with `TASK_ADD_REPO`.
     */
    repo?: TaskRepo;
    /** Per-run agent overrides — instructions (the run's persona) and the
     *  built-in tools it must not have. */
    agent?: {
      instructions?: string;
      disallowedTools?: string[];
    };
    /**
     * A real git ref this run must land on instead of its own derived branch —
     * the head branch of the pull request a re-run has to update. Without it
     * every re-run gets a fresh `thread:<id>` key, forks a new branch off the
     * default, and opens a SECOND pull request for the same task.
     */
    pinnedRef?: string | null;
    /** Admission class for this run. See `dispatch-queue/run-priority.ts`. */
    runClass?: RunClass;
    /**
     * Model tier for a sandbox-hosted run. `reviewer` puts a verdict-only run
     * on a cheaper model than the Super Agent — see `claude-code-env.ts`.
     * Defaults to the builder's model, which is what every run used before.
     */
    modelClass?: ClaudeCodeModelClass;
    /**
     * Deterministic thread id + run workflow id, for a caller whose triggers can
     * race (the reviewer enqueues). Both are `INSERT … ON CONFLICT DO NOTHING`
     * in effect: the losing racer gets `isNew: false` and nothing is dispatched
     * twice. Omit for a caller with a single trigger.
     */
    fence?: { threadId: string; workflowID: string };
    /** Extra thread metadata, merged over the run's own — how a Jira-triggered
     *  run is stamped for its tool surface and the monitoring filter. */
    metadata?: Record<string, unknown>;
    /** The agent the run is: the card's project, or an automation's own.
     *  Defaults to the org's Super Agent. */
    agentId?: string;
    /** The automation trigger that fired this run, stamped on the thread so
     *  the automation's run history lists it. */
    triggerId?: string;
    /** The Super Agent's comment the run's thread on the card hangs off,
     *  written once the run is dispatched. Omitted when the caller's own
     *  comment is the root (a mention) or no board shows the card (Jira). */
    runRoot?: string;
  },
): Promise<{ threadId: string; isNew: boolean }> {
  const organizationId = task.organizationId;
  const userId = memberRunActsAs(task);
  const harnessId = taskRunHarness(task.harnessId, opts.runClass);

  // The Kanban gate, at the point that spends.
  //
  // `kanban` is an Ultra feature, and until now it was enforced ONLY by the
  // client's tab paywall — a dialog in a browser. Every TASK_BOARD_* tool sits
  // in the basic-usage capability, granted to every member of every org, so a
  // Free org could create a card and re-run it through the tool REST endpoint
  // and get a working, unbilled agent fleet. The gateway built a chokepoint for
  // this (`POST /api/teams/:org/tasks/claim`, with its 402 and its trial
  // grants) and mesh never called it.
  //
  // Gated HERE rather than on the ~25 board tools: reading and organising a
  // board costs nothing, dispatching an agent run is the thing that spends. The
  // budget stop rides along for the same reason.
  //
  // Both fail OPEN when the gateway has no answer, like every other gate.
  if (!(await orgHasFeature(ctx, organizationId, "kanban"))) {
    throw new FeatureNotInPlanError(
      "Running a task agent needs the kanban feature, which this plan does not include.",
      "kanban",
    );
  }
  await assertAiBudget(ctx, organizationId, "running a task agent");

  await assertNotFrozenDemoCard(ctx, task);

  const model = await resolveTaskRunModel(
    ctx,
    organizationId,
    userId,
    harnessId,
  );
  const agentId = opts.agentId ?? getDecopilotId(organizationId);

  // Best-effort: an unreadable row costs the run its house rules, never the dispatch.
  const boardPrompt = await ctx.storage.taskBoardPrompts
    .promptFor(organizationId, opts.rulesColumn)
    .catch(() => undefined);
  const appendInstructions = withBoardPrompt(opts.system, boardPrompt);
  const agent = {
    ...opts.agent,
    ...(appendInstructions ? { appendInstructions } : {}),
  };
  const prompt = opts.prompt;

  const thread = await ctx.storage.threads.create({
    ...(opts.fence ? { id: opts.fence.threadId } : {}),
    ...(opts.triggerId ? { trigger_id: opts.triggerId } : {}),
    organization_id: organizationId,
    title: opts.title,
    status: "in_progress",
    virtual_mcp_id: agentId,
    // Consume/terminal writer skips v1 threads — pin v2 or the run never completes.
    message_storage_version: 2,
    harness_id: harnessId,
    created_by: userId,
    // Not the computed default: a project with `fastPreview` would make it `cms`, and a card's run works in a sandbox.
    metadata: { runtime: "sandbox" },
  });
  // Another trigger already created this run — it owns the dispatch.
  if (!thread.isNew) return { threadId: thread.id, isNew: false };

  // Bind the repo to the thread the way `load_repo` does — it's the only place a
  // repo persists for the synthetic Super Agent, and it's what makes
  // `resolveSandboxBranch` hand this run a sandbox with the checkout in it. The
  // branch must be the repo-specific one or the run lands in the shared
  // "ephemeral" sandbox with no repo.
  //
  // NOT marked `read_only` any more. A sandbox-hosted run used to answer exactly
  // the one prompt it was dispatched with, so the thread was closed to
  // follow-ups; the messages POST now accepts them and the harness resumes its
  // Claude Code session, which the daemon carries between pods on the org's home
  // volume. The flag and its 409 still exist for a thread that really is closed
  // — nothing sets it.
  //
  // The session is the ONLY context a follow-up gets: the dispatch wire carries
  // one `userMessage` (`harnessStreamInputSchema`) and no history, so a turn
  // whose session did not restore reads "also make it blue" with nothing to
  // resolve "it" against. That is the failure mode `WaitHomeReady` is bounded
  // around, and it is why the home volume is a requirement rather than an
  // optimization.
  const metadata = {
    ...(thread.metadata ?? {}),
    ...(opts.metadata ?? {}),
    ...(appendInstructions
      ? { [TASK_RUN_INSTRUCTIONS_KEY]: appendInstructions }
      : {}),
    // Read back by `resolveSandboxBranch` at provision time (via the thread, so
    // a durable re-dispatch resolves the same pod). See `pinnedRef` above.
    ...(opts.pinnedRef ? { pinnedRef: opts.pinnedRef } : {}),
    ...(opts.repo
      ? {
          repository: {
            url: opts.repo.url,
            owner: opts.repo.owner,
            name: opts.repo.name,
            ...(opts.repo.installationId !== undefined
              ? { installationId: opts.repo.installationId }
              : {}),
            ...(opts.repo.connectionId
              ? { connectionId: opts.repo.connectionId }
              : {}),
            ...(opts.repo.repositoryId
              ? { repositoryId: opts.repo.repositoryId }
              : {}),
          },
        }
      : {}),
  };
  // A sandbox-hosted run with no repo still needs a sandbox of its OWN: it is
  // about to clone into it (`TASK_ADD_REPO`), and the repo-less default is the
  // "ephemeral" sandbox SHARED across the user's threads — two task runs cloning
  // different repos into one pod. The bare `thread:<id>` key is what
  // `resolveSandboxBranch` holds onto for the whole run even once a repo lands,
  // so the claim handle can't move out from under the live pod.
  const sandboxBranch = opts.pinnedRef
    ? opts.pinnedRef
    : opts.repo
      ? threadBranch(thread.id, opts.repo.id)
      : threadBranch(thread.id);
  await ctx.storage.threads.update(thread.id, {
    metadata,
    branch: sandboxBranch,
    updated_by: userId,
  });

  // Link the run thread to the task (many-to-many) so the board can render it
  // in the card and derive its live run state.
  await ctx.storage.taskBoard.linkThread(task.id, thread.id, organizationId);

  const requestMessage = {
    id: crypto.randomUUID(),
    role: "user" as const,
    parts: [{ type: "text" as const, text: prompt }],
    // The chat POST path gets this from the browser; a dispatched run has no
    // browser, so stamp it here. It rides the mirrored `data-user-message`
    // chunk, which is otherwise timestamp-less — a viewer replaying the stream
    // then sorts this turn by arrival time, i.e. after the reply it triggered.
    metadata: { created_at: new Date().toISOString() },
  };

  // Persist the user turn BEFORE dispatch (as POST /messages does) so it lands
  // with an early created_at. The projector runs concurrently with the run's own
  // prepareRun user-message emit; if it projects the assistant reply first, that
  // reply gets base = Date.now() (no user parts yet) and the user message then
  // persists with a LATER created_at — inverting their order in the UI. Writing
  // it here first guarantees user-before-assistant ordering. Idempotent: the
  // run's own emit reuses this same message id (ON CONFLICT keeps this row).
  await new PartEmitter({
    storage: ctx.storage.threads.messageParts(),
    orgId: organizationId,
    threadId: thread.id,
    runId: thread.id,
  }).emitRequestMessage(requestMessage);

  await enqueueThreadRun(
    {
      threadId: thread.id,
      source: "background-tool",
      request: {
        messages: [requestMessage],
        models: {
          credentialId: model.credentialId,
          thinking: { id: model.modelId, title: model.modelMeta.title },
        },
        agent: { id: agentId, ...agent },
        temperature: opts.temperature,
        toolApprovalLevel: "auto",
        mode: "default",
        organizationId,
        userId,
        harnessId,
        // Only meaningful for the repo-less sandbox run above: `resolveSandboxBranch`
        // derives the key from the thread's repo when there is one, and needs the
        // explicit bare key when there isn't. Carried in the durable snapshot, so a
        // recovered re-dispatch resolves the same pod.
        ...(opts.repo ? {} : { branch: sandboxBranch }),
        taskId: thread.id,
        // `runClass` orders admission when the pod is at its cap — a reviewer or
        // a retry outranks a brand-new task (see dispatch-queue/run-priority.ts).
        // A free-form metadata string, so it changes no schema and no DBOS step
        // I/O. Defaults to a new task: the class that nothing is waiting on.
        runMetadata: {
          taskBoardItemId: task.id,
          [RUN_CLASS_METADATA_KEY]: opts.runClass ?? "new_task",
          ...(opts.modelClass && opts.modelClass !== "default"
            ? { [MODEL_CLASS_METADATA_KEY]: opts.modelClass }
            : {}),
        },
      },
    },
    opts.fence ? { workflowID: opts.fence.workflowID } : undefined,
  );

  // Best-effort: without its comment the run still shows, as an activity row.
  if (opts.runRoot) {
    await ctx.storage.taskBoard
      .createRunRoot({
        taskBoardItemId: task.id,
        organizationId,
        threadId: thread.id,
        body: opts.runRoot,
      })
      .catch((err) =>
        console.error("[task-board] run root comment failed", err),
      );
  }
  await emitRunLinked(ctx, task.id, organizationId);

  return { threadId: thread.id, isNew: true };
}
