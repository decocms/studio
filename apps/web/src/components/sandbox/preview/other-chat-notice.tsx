import { createContext, use } from "react";
import { Button } from "@decocms/ui/components/button.tsx";
import { useT } from "@/i18n/use-t.ts";
import { useThreadNavigate } from "@/layouts/thread-route";

/**
 * The thread the project's panel shows, set only while the chat beside it is a
 * coding session on another thread. That session edits a different sandbox, so
 * nothing it changes reaches this preview: the notice says so and offers to
 * move the chat onto the panel's thread.
 */
export const PanelDraftThreadContext = createContext<string | null>(null);

/** Harnesses that run in a sandbox of their own. */
const SANDBOX_HARNESSES = new Set(["claude-code", "codex"]);

/** Whether the chat beside the panel edits another thread's sandbox. */
export function isSeparateThreadSandbox(args: {
  /** The chat's own thread. */
  chatThread: { id: string; harness_id?: string | null } | null;
  /** The thread the panel shows. */
  panelThreadId: string | null;
  /** Entering a coding project already moves the chat onto the panel's thread. */
  followProject: boolean;
}): boolean {
  const { chatThread, panelThreadId, followProject } = args;
  if (followProject || !chatThread || !panelThreadId) return false;
  if (!SANDBOX_HARNESSES.has(chatThread.harness_id ?? "")) return false;
  return chatThread.id !== panelThreadId;
}

export function OtherChatNotice() {
  const t = useT();
  const panelThreadId = use(PanelDraftThreadContext);
  const navigateThread = useThreadNavigate();
  if (!panelThreadId) return null;
  return (
    <div
      role="status"
      data-testid="preview-other-chat-notice"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground"
    >
      <span className="min-w-0 flex-1">
        {t("sandbox.preview.otherChat.body")}
      </span>
      <Button
        size="sm"
        variant="outline"
        onClick={() => navigateThread(panelThreadId, (prev) => prev)}
      >
        {t("sandbox.preview.otherChat.action")}
      </Button>
    </div>
  );
}
