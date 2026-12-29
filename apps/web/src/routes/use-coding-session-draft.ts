import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { useOptionalChatTask } from "@/components/chat/chat-context";
import { useSandboxLifecycle } from "@/components/sandbox/hooks/sandbox-lifecycle-context";
import { useSandboxEvents } from "@/components/sandbox/hooks/use-sandbox-events";
import { useSessionRuntime } from "@/hooks/use-session-runtime";
import { useT } from "@/i18n/use-t.ts";
import {
  type CodingSessionDraft,
  type CodingSessionDraftOutcome,
  codingSessionDraft,
  codingSessionDraftCalls,
  listedToolName,
  readCreateDraftResult,
  readUpdateDraftResult,
} from "./coding-session-draft.ts";
import { createCodingSessionDraftStore } from "./coding-session-draft-store.ts";

const store = createCodingSessionDraftStore(50);

async function wireCodingSessionDraft(
  client: Client,
  tools: readonly { name: string; _meta?: Record<string, unknown> }[],
  target: CodingSessionDraft,
): Promise<CodingSessionDraftOutcome> {
  const [create, update] = codingSessionDraftCalls(target);
  const createName = listedToolName(tools, create.name);
  const updateName = listedToolName(tools, update.name);
  if (!createName || !updateName) {
    return {
      kind: "failed",
      message: `the editor connection lists no ${createName ? update.name : create.name} tool`,
    };
  }
  const created = readCreateDraftResult(
    (await client.callTool({
      name: createName,
      arguments: create.arguments,
    })) as CallToolResult,
  );
  if (created.kind !== "wired") return created;
  return readUpdateDraftResult(
    (await client.callTool({
      name: updateName,
      arguments: update.arguments,
    })) as CallToolResult,
    target.previewServerUrl,
  );
}

/**
 * Editor v8: points a draft named after a coding session's branch at its
 * sandbox's dev server, once per (thread, sandbox origin), and returns that
 * draft once it is wired, for the app's host context (`project.draft`).
 * Undefined outside a coding session, before the sandbox serves, and when the
 * wiring failed (the person is told why).
 */
export function useCodingSessionDraft({
  client,
  tools,
  appToolName,
  editorV8,
  org,
  site,
}: {
  client: Client;
  tools: readonly { name: string; _meta?: Record<string, unknown> }[];
  appToolName: string;
  editorV8: boolean;
  org: string;
  site: string | null | undefined;
}): string | undefined {
  const t = useT();
  const task = useOptionalChatTask();
  const session = useSessionRuntime(task?.virtualMcpId);
  const { previewUrl } = useSandboxLifecycle();
  const events = useSandboxEvents();
  const target = codingSessionDraft({
    editorV8,
    appToolName,
    runtime: session.resolved ? session.runtime : null,
    threadId: task?.activeTask?.id ?? null,
    branch: task?.currentBranch ?? null,
    previewUrl,
    devServerRunning: events.lifecycle.phase === "running",
    org,
    site,
  });
  const outcome = useSyncExternalStore(store.subscribe, () =>
    target ? store.get(target.key) : null,
  );
  if (target) {
    const messages = {
      forbidden: t("siteEditor.codingSession.forbidden"),
      failed: t("siteEditor.codingSession.failed"),
    };
    store.claim(
      target.key,
      () => wireCodingSessionDraft(client, tools, target),
      (done) => {
        if (done.kind === "wired") return;
        console.warn(
          "[coding session] the Site Editor could not preview the sandbox:",
          done.message,
        );
        toast.warning(messages[done.kind]);
      },
    );
  }
  return target && outcome?.kind === "wired" ? target.draft : undefined;
}
