/**
 * Real-user timings of the site editor's flows: one PostHog event per finished
 * flow, so windows can be compared by flow, outcome and content backend.
 * PostHog adds the browser, OS, device and organization group on its own.
 *
 * Flows:
 * - `preview_load`: the preview mounted → its frame's first load.
 * - `section_open`: a section picked (preview click or list) → the next paint.
 * - `content_change`: an edit, discard or publish → the preview shows it
 *   (content-sync.ts: the "Saving…" indicator's whole life).
 * - `preview_render`: an in-place render posted to the frame → it ended.
 * - `save`: one autosave's write, retries and conflict reads included.
 * - `publish`: a click on Publish (or Submit for review) → it settled.
 *
 * No error message is sent: it can carry site content. The error's class name,
 * and its code or status when it has one, are enough to group failures.
 */

import { track } from "@/lib/posthog-client";
import type { ContentBackend } from "./content-backend";

export const EDITOR_FLOW_EVENT = "perf_editor_flow";

export type EditorFlow =
  | "preview_load"
  | "section_open"
  | "content_change"
  | "preview_render"
  | "save"
  | "publish";

/**
 * `needs_input`: the flow stopped to ask the user something (a publish over
 * blocks deleted on the base). `abandoned`: what it waited for went away (the
 * preview closed before showing the change).
 */
export type EditorFlowOutcome =
  | "ok"
  | "error"
  | "timeout"
  | "needs_input"
  | "abandoned";

export type EditorFlowProps = Record<string, string | number | boolean | null>;

type Sink = (event: string, properties: Record<string, unknown>) => void;

let sink: Sink = track;

/** Test seam: where the events go (PostHog by default). */
export function setEditorFlowSink(next: Sink | null) {
  sink = next ?? track;
}

/** Which content backend a flow ran on: v7 decofile or v8 by source. */
export function editorBackendLabel(
  backend: ContentBackend | null | undefined,
): string {
  if (!backend) return "unknown";
  if (backend.kind === "legacy") return "v7";
  if (backend.kind === "protocol") return `v8_${backend.source}`;
  return backend.kind;
}

/** What groups a failure without its message. */
export function editorFlowError(error: unknown): EditorFlowProps {
  if (!(error instanceof Error)) return { error_kind: typeof error };
  const props: EditorFlowProps = { error_kind: error.name };
  if ("code" in error && typeof error.code === "string") {
    props.error_code = error.code;
  }
  if ("status" in error && typeof error.status === "number") {
    props.error_status = error.status;
  }
  return props;
}

export function reportEditorFlow(
  flow: EditorFlow,
  outcome: EditorFlowOutcome,
  startedAt: number,
  props: EditorFlowProps = {},
) {
  sink(EDITOR_FLOW_EVENT, {
    ...props,
    flow,
    outcome,
    duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
  });
}

/**
 * A flow timed elsewhere, with its duration already measured: the deco Editor
 * MCP App's (Editor v8), validated by `mcp-apps/editor-app-flows.ts`.
 */
export function forwardEditorFlowEvent(props: EditorFlowProps) {
  sink(EDITOR_FLOW_EVENT, props);
}

/** Times `run` as one flow: `ok` when it resolves, `error` when it throws. */
export async function timeEditorFlow<T>(
  flow: EditorFlow,
  props: EditorFlowProps,
  run: () => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();
  try {
    const result = await run();
    reportEditorFlow(flow, "ok", startedAt, props);
    return result;
  } catch (error) {
    reportEditorFlow(flow, "error", startedAt, {
      ...props,
      ...editorFlowError(error),
    });
    throw error;
  }
}

/**
 * Times an interaction whose result is rendered synchronously: from now to the
 * frame painted after it. A task queued from `requestAnimationFrame` runs once
 * that frame has been presented.
 */
export function reportAfterNextPaint(flow: EditorFlow, props: EditorFlowProps) {
  if (typeof requestAnimationFrame !== "function") return;
  const startedAt = performance.now();
  requestAnimationFrame(() => {
    setTimeout(() => reportEditorFlow(flow, "ok", startedAt, props), 0);
  });
}
