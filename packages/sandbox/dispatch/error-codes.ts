/**
 * The daemon's terminal code for a run its pod could not finish: the daemon is
 * shutting down (SIGTERM → `CancelAll`, i.e. the pod was evicted or scaled in)
 * or the client's connection dropped. NOT `cancelled` — nobody asked for this
 * to stop, the work is in the checkout (and, on shutdown, pushed to the branch
 * by the publish that runs right after), and the turn is continuable on a
 * replacement pod.
 *
 * Kept here rather than next to the daemon because both ends must agree on the
 * literal: the daemon writes it, `sandbox-dispatch-client` maps it to
 * `SandboxUnreachableError`.
 */
export const SANDBOX_GONE_TERMINAL_CODE = "sandbox_gone";

/**
 * The daemon's terminal code for an attempt displaced by a takeover — another
 * dispatch now owns the run, so this attempt's stream ends without a failure.
 *
 * Kept here for the same reason as `SANDBOX_GONE_TERMINAL_CODE`: the daemon
 * writes the literal (`terminalFrame("superseded", ...)` in dispatch.go),
 * `sandbox-dispatch-client` maps it to `RunSupersededError`.
 */
export const SUPERSEDED_TERMINAL_CODE = "superseded";

/**
 * Ends a dispatch body whose client asked to leave the run
 * (`POST /_sandbox/runs/:runId/detach`). The run is still going in the sandbox,
 * and the next dispatch of the same runId continues its stream from the next
 * frame. `sandbox-dispatch-client` maps it to `RunDetachedError`.
 */
export const DETACHED_TERMINAL_CODE = "detached";

/**
 * The daemon's terminal code for a run it ended because the sandbox lost its
 * outbound network: the model's host stayed unreachable for a minute while the
 * run wrote nothing (`watchOffline` in daemon-go/internal/dispatch/offline.go).
 * Its message starts with `SANDBOX_UNREACHABLE_PREFIX`; `sandbox-dispatch-client`
 * continues the turn on a replacement sandbox, and fails with it only once the
 * continuation runs out.
 */
export const SANDBOX_OFFLINE_TERMINAL_CODE = "sandbox_offline";

/**
 * Stable marker on every `SandboxUnreachableError` message — same convention as
 * `[CREDITS]`: a prefix that survives the trip
 * through an error part's text, so a reader downstream can recognize the class
 * without matching prose.
 *
 * The reader is `isTransientRunFailure` (tools/task-board/transient-failure.ts),
 * which decides whether a failed task run is worth re-dispatching. It used to
 * match each of these messages by wording and matched none of them, so the most
 * common infrastructure failure there is got the unknown-error budget of one
 * attempt instead of the full three.
 */
export const SANDBOX_UNREACHABLE_PREFIX = "[SANDBOX_UNREACHABLE]";
