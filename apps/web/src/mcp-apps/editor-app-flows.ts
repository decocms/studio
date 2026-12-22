/**
 * Editor v8: the deco Editor MCP App times the same flows as the built-in
 * editor (`sections-editor/editor-telemetry.ts`) and posts each one as an MCP
 * log message (`notifications/message`, logger `perf_editor_flow`). The bridge
 * (`use-app-bridge.ts`) sends it on to PostHog only from the Editor app's
 * frame: a URL frame on an allowlisted origin (its transport is pinned to that
 * origin and to the frame's window) opened by `open_site_editor`.
 *
 * What the app sends is not trusted: only the known props are kept, each
 * string must be a short identifier (no spaces, `@` or `/`, so no message,
 * email, URL or path gets through), numbers must be finite, and a duration
 * outside 0..1 h drops the event.
 */

import { z } from "zod";
import {
  EDITOR_FLOW_EVENT,
  type EditorFlowProps,
  forwardEditorFlowEvent,
} from "@/components/sections-editor/editor-telemetry";

export { EDITOR_FLOW_EVENT };

/** The Editor's app tool (`editor-app-routes.ts`). */
const EDITOR_APP_TOOL = "open_site_editor";

const MAX_DURATION_MS = 60 * 60 * 1000;

/** A short identifier: a flow's label, a backend, an error's class or code. */
const label = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/);
const count = z.number().finite();

/** The props an app may send besides flow, outcome and duration_ms. */
const EXTRA = {
  backend: label,
  surface: label,
  source: label,
  kind: label,
  mode: label,
  viewport: label,
  step: label,
  error_kind: label,
  error_code: z.union([label, count]),
  error_status: count,
  writes: count,
  failed_writes: count,
  blocks: count,
  rounds: count,
  save_ms: count.nullable(),
  preview_ms: count.nullable(),
  page_age_ms: count,
  waited_for_preview: z.boolean(),
  shows_published: z.boolean(),
  published: z.boolean(),
  create: z.boolean(),
} satisfies Record<string, z.ZodType>;

const FlowSchema = z.object({
  flow: z.enum([
    "preview_load",
    "section_open",
    "content_change",
    "preview_render",
    "save",
    "publish",
  ]),
  outcome: z.enum(["ok", "error", "timeout", "needs_input", "abandoned"]),
  duration_ms: z.number().finite().min(0).max(MAX_DURATION_MS),
  editor: z.literal("v8"),
});

/** The event's props, or null when `data` is not a valid flow. Unknown props
 *  and a prop of the wrong shape are dropped, not the whole event. */
export function editorAppFlowProps(data: unknown): EditorFlowProps | null {
  const head = FlowSchema.safeParse(data);
  if (!head.success) return null;
  const raw = data as Record<string, unknown>;
  const props: EditorFlowProps = {};
  for (const [key, schema] of Object.entries(EXTRA)) {
    if (!(key in raw)) continue;
    const value = (schema as z.ZodType).safeParse(raw[key]);
    if (value.success) props[key] = value.data as EditorFlowProps[string];
  }
  return {
    ...props,
    flow: head.data.flow,
    outcome: head.data.outcome,
    duration_ms: Math.round(head.data.duration_ms),
    editor: head.data.editor,
  };
}

/** Whether a frame may report editor flows: the Editor app loaded by URL. */
export function acceptsEditorFlows(
  frameUrl: string | null,
  toolName: string | undefined,
): boolean {
  return !!frameUrl && toolName === EDITOR_APP_TOOL;
}

/** A log message from an app frame. True when it was an editor flow (sent on
 *  or dropped): the caller logs nothing else for it. */
export function handleEditorFlowLog(
  message: { logger?: string; data?: unknown },
  accepted: boolean,
): boolean {
  if (message.logger !== EDITOR_FLOW_EVENT) return false;
  if (!accepted) return true;
  const props = editorAppFlowProps(message.data);
  if (props) forwardEditorFlowEvent(props);
  return true;
}
