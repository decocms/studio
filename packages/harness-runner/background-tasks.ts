import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

const SETTLED = new Set(["completed", "failed", "killed"]);

/**
 * Background tasks (Bash `run_in_background`, async subagents) still running.
 * The CLI starts a turn on its own when one settles, so a run with any left is
 * not finished at its turn's `result`.
 */
export class BackgroundTasks {
  private readonly running = new Set<string>();
  /** Whether any task ran, settled or not. */
  any = false;

  observe(message: SDKMessage): void {
    if (message.type !== "system") return;
    switch (message.subtype) {
      case "task_started":
        if (message.is_backgrounded && !message.ambient) {
          this.add(message.task_id);
        }
        return;
      case "task_updated": {
        const { patch } = message;
        if (patch.status && SETTLED.has(patch.status)) {
          this.running.delete(message.task_id);
        } else if (patch.is_backgrounded) {
          this.add(message.task_id);
        }
        return;
      }
      case "task_notification":
        this.running.delete(message.task_id);
        return;
    }
  }

  private add(taskId: string): void {
    this.running.add(taskId);
    this.any = true;
  }

  get size(): number {
    return this.running.size;
  }
}
