import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { useOptionalChatTask } from "@/components/chat/chat-context";
import { useSandboxLifecycle } from "@/components/sandbox/hooks/sandbox-lifecycle-context";
import { useSandboxEvents } from "@/components/sandbox/hooks/use-sandbox-events";
import { useSessionRuntime } from "@/hooks/use-session-runtime";
import { useT } from "@/i18n/use-t.ts";
import { EDITOR_APP_TOOL } from "@/components/sidebar/editor-app-routes";
import { useScopeId } from "@/hooks/use-project-scope";
import { authClient } from "@/lib/auth-client";
import { useVirtualMCPNonBlocking } from "@/sdk";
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
  draftAddressCleared,
  listDraftsCall,
  readListedDrafts,
  recordedSandboxOrigins,
  staleSessionDrafts,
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

/** How many stale drafts one opening of the Site Editor clears. */
const STALE_DRAFTS_PER_OPEN = 3;

/**
 * Clears the person's own coding-session drafts whose sandbox is gone
 * (`staleSessionDrafts`), with their own session, and reports whether the
 * open session's draft was cleared elsewhere.
 */
async function clearStaleSessionDrafts(
  client: Client,
  tools: ListedTools,
  at: {
    org: string;
    site: string;
    userId: string;
    projectMetadata: unknown;
    activeDraft: string | null;
    activePreviewUrl: string | null;
  },
): Promise<{ activeCleared: boolean }> {
  const list = listDraftsCall(at);
  const listName = listedToolName(tools, list.name);
  const updateName = listedToolName(tools, "update_draft");
  if (!listName || !updateName) return { activeCleared: false };
  const drafts = readListedDrafts(
    (await client.callTool({
      name: listName,
      arguments: list.arguments,
    })) as CallToolResult,
  );
  const stale = staleSessionDrafts({
    drafts,
    userId: at.userId,
    liveOrigins: recordedSandboxOrigins(at.projectMetadata, [
      at.activePreviewUrl,
    ]),
    activeDraft: at.activeDraft,
    limit: STALE_DRAFTS_PER_OPEN,
  });
  for (const draft of stale) {
    const call = codingSessionClearCall({ org: at.org, site: at.site, draft });
    const result = (await client.callTool({
      name: updateName,
      arguments: call.arguments,
    })) as CallToolResult;
    if (result.isError) {
      console.warn(
        "[coding session] could not clear a stale draft's preview:",
        draft,
      );
    }
  }
  return {
    activeCleared:
      !!at.activeDraft && draftAddressCleared(drafts, at.activeDraft),
  };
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
 * when the person stops the sandbox. Once per page session, also clears the
 * person's own drafts whose sandbox is gone.
 */
export function useCodingSessionDraftWith({
  store,
  client,
  tools,
  input,
  owner,
  messages,
}: {
  store: CodingSessionDraftStore;
  client: Client;
  tools: ListedTools;
  input: CodingSessionDraftInput;
  /** Who is looking, and the project's row (undefined while it loads). */
  owner: { userId: string | null; projectMetadata: unknown };
  messages: { forbidden: string; unsupported: string; failed: string };
}): string | undefined {
  const session = codingSession(input);
  if (session) {
    store.observeServing(
      session.sessionKey,
      codingSessionServing(session, input),
    );
  }
  const { userId, projectMetadata } = owner;
  const site = input.site;
  if (
    input.editorV8 &&
    input.appToolName === EDITOR_APP_TOOL &&
    site &&
    userId &&
    projectMetadata !== undefined
  ) {
    store.sweepOnce(`${input.org}/${site}/${userId}`, async () => {
      const { activeCleared } = await clearStaleSessionDrafts(client, tools, {
        org: input.org,
        site,
        userId,
        projectMetadata,
        activeDraft: session?.draft ?? null,
        activePreviewUrl: input.previewUrl,
      });
      if (activeCleared && session) store.rearm(session.sessionKey);
    });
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
  const { data: auth } = authClient.useSession();
  const project = useVirtualMCPNonBlocking(useScopeId());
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
    owner: {
      userId: auth?.user?.id ?? null,
      projectMetadata: project ? (project.metadata ?? null) : undefined,
    },
    messages: {
      forbidden: t("siteEditor.codingSession.forbidden"),
      unsupported: t("siteEditor.codingSession.unsupported"),
      failed: t("siteEditor.codingSession.failed"),
    },
  });
}
