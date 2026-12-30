/**
 * Every 10 minutes, one pod clears the drafts of coding sessions whose sandbox
 * was reaped (`coding-session-draft-sweep.ts`). One step for the whole tick:
 * its I/O is recorded in the DBOS system database, so it returns counts.
 */

import { DBOS, SchedulerMode } from "@dbos-inc/dbos-sdk";
import { getDb } from "@/database";
import { getOrInitSharedRunner } from "@/sandbox/lifecycle";
import { getSettings } from "@/settings";
import {
  createSweepMemory,
  editorSandboxProjects,
  type SweepOutcome,
  sweepCodingSessionDrafts,
} from "./coding-session-draft-sweep";
import { ownerEditorOpener } from "./owner-editor";

/** Minutes 9, 19, 29…: off the other 10-minute sweeps' ticks. */
const CODING_SESSION_DRAFT_SWEEP_CRONTAB = "9,19,29,39,49,59 * * * *";

const memory = createSweepMemory();

async function sweepOnce(): Promise<SweepOutcome | null> {
  const runner = await getOrInitSharedRunner();
  if (!runner) return null;
  const { db } = getDb();
  return sweepCodingSessionDrafts({
    projects: () => editorSandboxProjects(db),
    alive: (handle) => runner.alive(handle),
    openEditor: ownerEditorOpener(db),
    memory,
  });
}

async function codingSessionDraftSweepWorkflowFn(
  _scheduledTime: Date,
  _currentTime: Date,
): Promise<void> {
  const outcome = await DBOS.runStep(sweepOnce, {
    name: "sweepCodingSessionDrafts",
  });
  if (outcome && (outcome.gone > 0 || outcome.failed > 0)) {
    console.log(
      `[coding-session-draft-sweep] probed ${outcome.probed}, gone ${outcome.gone}, cleared ${outcome.cleared}, failed ${outcome.failed}`,
    );
  }
}

let registeredWorkflow: typeof codingSessionDraftSweepWorkflowFn | null = null;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerCodingSessionDraftSweepWorkflow(): void {
  if (registeredWorkflow) return;
  if (!getSettings().agentSandboxEnabled) return;
  registeredWorkflow = DBOS.registerWorkflow(
    codingSessionDraftSweepWorkflowFn,
    {
      name: "codingSessionDraftSweepWorkflow",
    },
  );
  DBOS.registerScheduled(registeredWorkflow, {
    name: "codingSessionDraftSweepWorkflow",
    crontab: CODING_SESSION_DRAFT_SWEEP_CRONTAB,
    mode: SchedulerMode.ExactlyOncePerIntervalWhenActive,
  });
}
