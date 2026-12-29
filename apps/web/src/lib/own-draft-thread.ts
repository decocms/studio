import type { Task } from "@/components/chat/task/types";

/**
 * Whether opening `thread` may name the draft on its branch, or change it: only
 * for the viewer's own chat. A card's run saves nothing on the project, also
 * when its branch is a real one (a pull request's).
 */
export function isOwnDraftThread(
  thread: Pick<Task, "created_by" | "metadata"> | null | undefined,
  userId: string | null | undefined,
): boolean {
  return (
    !!userId &&
    thread?.created_by === userId &&
    !thread.metadata?.taskRunInstructions
  );
}
