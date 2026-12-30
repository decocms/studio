/**
 * Manually-maintained DBOS application version. Pins recovery compatibility so
 * deploys stop stranding in-flight workflows. DBOS's default is an MD5 of every
 * registered workflow's source, which churns on every bundled deploy — a new
 * hash means in-flight workflows of the old version have no executor able to
 * recover them, so they strand (the thread-gate "accepted and queued" wedge).
 * See docs/superpowers/specs/2026-06-25-dbos-app-version-pinning-design.md.
 *
 * NOTE: under DBOS Cloud (process.env.DBOS__CLOUD === "true") the SDK ignores
 * applicationVersion and uses its own env-supplied version instead. This repo
 * self-hosts and sets neither DBOS__CLOUD nor DBOS__APPVERSION, so the pin
 * takes full effect — but be aware of this if the deploy target ever changes.
 *
 * GLOBAL: one value for ALL registered workflows in the process. Fed to
 * DBOS.setConfig({ applicationVersion }) via buildDbosConfig().
 *
 * BUMP this (e.g. "1" -> "2") ONLY when a registered workflow changes such that
 * an in-flight instance becomes unrecoverable against the new code:
 *   - add / remove / reorder a step (DBOS.runStep / a registered step) in a workflow
 *   - change the recorded input/output contract of an existing step
 *   - change control flow so the step SEQUENCE differs on replay
 *   - an AI-SDK / library upgrade that alters any of the above
 *
 * Do NOT bump for recovery-compatible changes:
 *   - editing logic INSIDE a step (its recorded output is replayed, not re-run)
 *   - non-workflow code, comments, formatting, renames that don't change step order
 *
 * Bumping deliberately strands whatever is mid-flight on the prior version (a
 * one-time cost) — correct, because those instances ARE incompatible.
 *
 * EXEMPLAR — "3" -> "4" (unified-control-plane T3, `threadGateWorkflow`):
 * the gate's hosted-dispatch branch used to `await enqueueHostedHarness(...)`
 * — start the hosted child AND block until `handle.getResult()` resolved —
 * before proceeding to its `consumeRunProjection` step. That became
 * `startHostedHarness(...)`: start the child, do NOT await its result, fall
 * straight through to `consumeRunProjection`. Two things make this
 * version-bump-worthy rather than recovery-compatible:
 *   1. Dropping the `getResult()` wait removes a whole recorded parent-
 *      workflow operation from `threadGateWorkflow`'s journal — an in-flight
 *      v3 instance recovered against v4 code would replay dispatch, then look
 *      for a recorded "await the child" operation that the new code path
 *      never issues, and diverge.
 *   2. The step immediately after — `consumeRunProjection` — now runs at a
 *      structurally different point in time for the hosted topology: before,
 *      it always ran AFTER the child (and everything it published) had
 *      already finished; now it runs concurrently with the child and live-
 *      tails the stream (see `consume-run-projection.ts`). That's a genuine step-
 *      sequence/timing contract change on a durably-recorded step, not an
 *      edit confined to logic inside one step.
 * Deploy consequence: any v3 gate workflow still mid-flight at deploy time
 * (a message queued or a run in progress when the new pods roll out) strands
 * — no v4 executor can recover it, by design (see "Bumping deliberately
 * strands..." above). The existing Stop-button cancel path
 * (`cancelThreadGateHead` + `cancelHostedHarness`, `routes.ts`) is the
 * user-facing recovery: cancel the stranded gate/child and re-send.
 *
 * Version 6 makes the hosted runtime explicit in automation dispatch-step
 * output; replaying a version-5 request with no harness would be ambiguous
 * after coding-agent execution moved exclusively into the native app. It also
 * adds `validateHostedThread` as the first background-tool workflow step so
 * durable jobs from the retired desktop transport fail before doing work.
 *
 * Version 7 removes the per-seat billing workflows (`syncOrgBenefitsWorkflow`
 * + `benefitsSyncSweep`); in-flight v6 instances strand by design.
 *
 * Version 8 splits `jiraCommentPushWorkflow` from one step into one step per
 * external call — `resolveCommentTarget`, `readOrgSlug`, `attachCommentImage`
 * per screenshot, then `postCommentToJira` (which also gained recorded
 * arguments). Added and reordered steps, so a v7 instance replayed against v8
 * hits `stored.functionName !== funcName` on its first step and throws
 * `DBOSUnexpectedStepError`; those instances strand instead, by design. The
 * one already past its Jira POST is still not re-mirrored by the pull, which
 * cuts the echo by author account as well as by comment link (`sync.ts`).
 *
 * Version 9 turns the notification digest event-triggered:
 * `notificationDigestWorkflow` keeps its name but is now the safety-net sweep
 * (`loadOrphanedNotifications`, and a `claimForEmail` step before each send in
 * place of the old `stampEmailed` after it), and the new per-recipient
 * `notificationUserDigestWorkflow` carries the normal path. Steps were added,
 * removed and reordered, so a v8 digest instance replayed against v9 diverges.
 * Cheap to strand: the workflow was a five-minute tick that finishes in
 * milliseconds and holds nothing a user is waiting on.
 *
 * Version 10 adds `conflict` to `SweptPrState`, the recorded output of
 * `taskBoardGithubReadWorkflow`'s `readPrState` step. Same step sequence and
 * same GitHub call — only the recorded output contract widened, which is still
 * a v9 instance replaying against a shape it never wrote. Cheap to strand: one
 * throttled PR read the sweep re-issues on its next pass.
 *
 * Version 11 removes the Jira mirror's five workflows (`jiraSyncWorkflow` and
 * the comment, status, sprint and remote-link pushes) along with their
 * `jira-push` queue; in-flight v10 instances strand by design, the same way v7
 * stranded the billing sweeps. Nothing a person is waiting on: the pushes
 * mirrored board edits onto issues the board no longer copies.
 *
 * Version 12 adds `jiraPrMergeWorkflow`, whose steps are named per issue key.
 * A new workflow only needs the bump because the source guard keys on the
 * fileset; there are no v11 instances of it to strand.
 *
 * Version 13 removes `jiraPrMergeWorkflow` again: landing an issue's pull
 * requests is now an ordinary agent run started on the batch (`JIRA_RUN_START
 * { together }` with the `jira-merge` skill), so the workflow had no caller.
 * In-flight v12 instances strand by design; each was a retry loop around one
 * provider merge call, and every merge it did make is already recorded as a
 * comment on its issue.
 *
 * Version 14 adds `orderMonitorWorkflow`. Like 12, a new workflow needs the
 * bump only because the source guard keys on the fileset; there are no v13
 * instances of it to strand.
 *
 * Version 15 drops `orderMonitorWorkflow`'s card steps (`syncIncidentTask:*`)
 * and changes what `loadMonitoredStores` and `evaluateStore:*` record: a rule
 * crossing into alert now opens an alert inside the store's step. The
 * workflow is a scheduled sweep; an in-flight v14 tick strands and the next
 * tick reads the same lake.
 *
 * Version 16 adds `trafficMonitorWorkflow`. Like 14, a new workflow needs the
 * bump only because the source guard keys on the fileset.
 *
 * Version 17 adds `orderForecastWorkflow` and, after `orderMonitorWorkflow`'s
 * `evaluateStore:*` steps (whose recorded output now carries the day read), a
 * `planForecasts` step and a child workflow per forecast due. An in-flight
 * v16 tick strands; the next tick reads the same lake.
 *
 * Version 18 adds `alertEmailWorkflow`. Like 14 and 16, a new workflow needs
 * the bump only because the source guard keys on the fileset.
 *
 * Version 19 adds a `dispatchAlertsOpened` step to `orderMonitorWorkflow`
 * (before `planForecasts`) and to the end of `trafficMonitorWorkflow`, and
 * widens what `evaluateStore:*` and `evaluateOrgTraffic:*` record with the
 * alerts that step starts the `alert_opened` automations of. An in-flight v18
 * tick strands; the next tick reads the same lake.
 *
 * Version 20 adds `channelSegmentPumpWorkflow`, the debounced delivery of a
 * `channel_message` segment's turns to its thread. Like 14, 16 and 18, a new
 * workflow needs the bump only because the source guard keys on the fileset;
 * there are no v19 instances of it to strand. `fireAutomationWorkflow`'s
 * file changes too, but only to export the model resolution its prepare step
 * already ran: the same steps, recording the same output.
 *
 * Version 21 replaces `channelSegmentPumpWorkflow` (its own debounce wait
 * loop) with `channelSegmentTurnWorkflow` on a new queue
 * (`channel-segment-turns`), started by DBOS's `Debouncer` from
 * `channelSegmentDebounceWorkflow`, and adds `channelSegmentSweepWorkflow`.
 * The steps that store and offer channel messages now record the turns they
 * placed, for their workflow to debounce: `channelEventWorkflow`'s `offer`,
 * the hub forwarder's and Jira's. An in-flight v20 pump strands; a v21 turn
 * waits while a v20 pump of its segment is still live (`oldPumpLive`), and
 * the sweep debounces what a v20 pump left undelivered.
 *
 * Version 22 adds a `parse` step before `store` in `channelEventWorkflow`,
 * for a native webhook's delivery (input `native`): its provider maps the
 * raw body to events there, in place of the request. A worker's batch runs
 * the same steps as in v21, but a v21 pod given a native run would treat
 * its raw body as a batch. A v21 run a v22 pod no longer runs is started
 * again under v22 by the segment sweep (`restartStrandedChannelEvents`).
 *
 * Version 23 adds a `runToolCall` branch to `fireAutomationWorkflow` for an
 * automation with a `tool_call`. A v22 fire in flight recorded only the agent
 * steps, which replay unchanged; the bump keeps the source guard honest about
 * the new step sequence.
 *
 * Version 24 moves Jira's webhook onto the native `channelEventWorkflow`
 * run: a Jira delivery's run adds a `jiraTransition` step and the settle
 * wait's start before `parse`, and every native run an `afterStore` step
 * after `tidy` (the provider's post-store work). A native delivery about one
 * item (a Jira issue) runs on `channel-events-serial`, one per item at a
 * time. `jiraChannelWorkflow` (and its `jira-channel` queue) is removed. A
 * v23 pod would run a Jira run's `parse` with no Jira `handleWebhook` and
 * drop it, so the bump keeps those runs off v23 pods. A v23
 * `jiraChannelWorkflow` run still queued strands; the channel's 5-minute
 * sweep reads what it would have. v23 `channelEventWorkflow` runs are
 * started again under v24 by the segment sweep, as for v22.
 *
 * Version 25 adds a `policy` step to `channelEventWorkflow`, between `store`
 * and `offer`: the connection's policy (`tools/channels/policy-gate.ts`)
 * records the stored messages it lets through, and the offer takes only
 * those. A v24 run replayed on v25 would find `offer` where `policy` is
 * recorded. Native deco.chat runs also stop applying the allowlist in
 * `parse` (its lines are stored, then judged by the policy), so a v24 pod
 * must not run a v25 delivery. v24 runs are started again under v25 by the
 * segment sweep (`restartStrandedChannelEvents`), as for v22 and v24. The
 * sweep's own re-offer applies the policy inside its existing step.
 *
 * Version 26 adds a `provision` step to `channelEventWorkflow`, between
 * `policy` and `offer`, for a batch on the number's own connection with a
 * recent DM from a phone the policy lets through: one with no account gets
 * its user and org there. A v25 run replayed on v26 would find `offer`
 * recorded where `provision` now runs. v25 runs are started again under v26
 * by the segment sweep, as for v22.
 *
 * Version 27 makes a run wait for the files of the channel messages it
 * answers. `channelSegmentTurnWorkflow`'s `takeSegmentTurn` step may record
 * that files are on their way instead of a turn; the run then sleeps and
 * takes again. A `fireAutomationWorkflow` whose input has `channelMessage`
 * runs `channelFilesOnTheWay` steps, with sleeps between them, and a
 * `channelMessageFiles` step before `buildDispatchRequest`. A v26 pod would
 * read the new answer as a turn, or find the new steps recorded where it
 * dispatches, so the bump keeps the runs v27 pods started off v26 ones. The
 * segment sweep cancels the v26 turns left behind and debounces their
 * messages again under v27. A fire has no version until a pod takes it: a
 * v26 pod runs one without the files, and one enqueued by a v26 pod has no
 * `channelMessage`, and the same steps as before.
 *
 * Version 28 removes Jira's three scheduled sweeps. `jiraSettleWorkflow` and
 * `jiraChannelBackfillWorkflow` take the organization and the connection
 * instead of the integration's id, and `jiraTransition` and `settleJiraMove`
 * are tried again as `parse` is. After each failed try, a `nextTry` step
 * records whether and when the next one comes. A v27 settle wait or backfill
 * still running strands: the move starts nothing, the backfill is asked for
 * again. v27 `channelEventWorkflow` runs are started again under v28 by the
 * segment sweep, as for v22.
 */
export const DBOS_WORKFLOW_VERSION = "28";
