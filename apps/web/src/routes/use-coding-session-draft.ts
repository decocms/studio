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
  type CodingSession,
  type CodingSessionDraft,
  type CodingSessionDraftInput,
  type CodingSessionDraftOutcome,
  codingSession,
  codingSessionClearCall,
  codingSessionDraftCalls,
  codingSessionServing,
  codingSessionStopped,
  codingSessionWiring,
  listedToolName,
  readCreateDraftResult,
  readUpdateDraftResult,
} from "./coding-session-draft.ts";
import {
  type CodingSessionDraftStore,
  createCodingSessionDraftStore,
} from "./coding-session-draft-store.ts";

type ListedTools = readonly { name: string; _meta?: Record<string, unknown> }[];

const store = createCodingSessionDraftStore({ maxEntries: 50 });

function missingTool(name: string): CodingSessionDraftOutcome {
  return {
    kind: "failed",
    message: `the editor connection lists no ${name} tool`,
    permanent: true,
  };
}

async function wireCodingSessionDraft(
  client: Client,
  tools: ListedTools,
  target: CodingSessionDraft,
): Promise<CodingSessionDraftOutcome> {
  const [create, update] = codingSessionDraftCalls(target);
  const createName = listedToolName(tools, create.name);
  if (!createName) return missingTool(create.name);
  const updateName = listedToolName(tools, update.name);
  if (!updateName) return missingTool(update.name);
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
  );
}

async function clearCodingSessionDraft(
  client: Client,
  tools: ListedTools,
  session: CodingSession,
): Promise<void> {
  const call = codingSessionClearCall(session);
  const name = listedToolName(tools, call.name);
  if (!name) return;
  const result = (await client.callTool({
    name,
    arguments: call.arguments,
  })) as CallToolResult;
  if (result.isError) throw new Error(`${call.name} refused to clear`);
}

/**
 * {@link useCodingSessionDraft} over explicit inputs and store, for tests.
 * Wires once the session's own sandbox serves; once wired, keeps returning the
 * draft until the thread, its branch, or its runtime changes; wires again
 * when the sandbox serves again after it stopped; clears the draft's preview
 * when the person stops the sandbox.
 */
export function useCodingSessionDraftWith({
  store,
  client,
  tools,
  input,
  messages,
}: {
  store: CodingSessionDraftStore;
  client: Client;
  tools: ListedTools;
  input: CodingSessionDraftInput;
  messages: { forbidden: string; unsupported: string; failed: string };
}): string | undefined {
  const session = codingSession(input);
  if (session) {
    store.observeServing(
      session.sessionKey,
      codingSessionServing(session, input),
    );
  }
  const draft = useSyncExternalStore(store.subscribe, () =>
    session ? store.wiredDraft(session.sessionKey) : null,
  );
  const wiring = codingSessionWiring(session, input);
  if (wiring) {
    store.claim(
      wiring,
      () => wireCodingSessionDraft(client, tools, wiring),
      (failure) => {
        console.warn(
          "[coding session] the Site Editor could not preview the sandbox:",
          failure.message,
        );
        toast.warning(messages[failure.kind]);
      },
    );
  }
  if (session && codingSessionStopped(session, input)) {
    store.release(session, () =>
      clearCodingSessionDraft(client, tools, session),
    );
  }
  return draft ?? undefined;
}

/**
 * Editor v8: points a draft named after a coding session's branch at its
 * sandbox's dev server, once per (thread, branch, sandbox origin), and returns
 * that draft once it is wired, for the app's host context (`project.draft`).
 * Undefined outside a coding session, before the first wiring succeeds, and
 * when it failed (the person is told why).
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
  tools: ListedTools;
  appToolName: string;
  editorV8: boolean;
  org: string;
  site: string | null | undefined;
}): string | undefined {
  const t = useT();
  const task = useOptionalChatTask();
  const session = useSessionRuntime(task?.virtualMcpId);
  const lifecycle = useSandboxLifecycle();
  const events = useSandboxEvents();
  return useCodingSessionDraftWith({
    store,
    client,
    tools,
    input: {
      editorV8,
      appToolName,
      runtime: session.resolved ? session.runtime : null,
      threadId: task?.activeTask?.id ?? null,
      branch: task?.currentBranch ?? null,
      lifecycleBranch: lifecycle.branch,
      previewUrl: lifecycle.previewUrl,
      devServerRunning: events.lifecycle.phase === "running",
      userStopped: lifecycle.userStopped,
      org,
      site,
    },
    messages: {
      forbidden: t("siteEditor.codingSession.forbidden"),
      unsupported: t("siteEditor.codingSession.unsupported"),
      failed: t("siteEditor.codingSession.failed"),
    },
  });
}
