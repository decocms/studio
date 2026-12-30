/**
 * The Claude versions Studio defaults to, named once.
 *
 * The same model has a different id on each route, and the harness defaults
 * (`claude-code-env.ts`) and the tier defaults (`default-model.ts`) both read
 * them from here, so a version bump is one edit and the two cannot disagree.
 */
export interface ClaudeModelIds {
  /** Anthropic's API and a linked Claude subscription. */
  anthropic: string;
  /** OpenRouter, and the Deco AI Gateway that provisions OpenRouter keys. */
  openrouter: string;
  /** GitHub Copilot's Anthropic-compatible endpoint. */
  copilot: string;
}

function claudeModelIds(
  family: "opus" | "sonnet",
  major: number,
  minor: number,
): ClaudeModelIds {
  return {
    anthropic: `claude-${family}-${major}-${minor}`,
    openrouter: `anthropic/claude-${family}-${major}.${minor}`,
    copilot: `claude-${family}-${major}.${minor}`,
  };
}

export const CLAUDE_OPUS = claudeModelIds("opus", 5, 6);
export const CLAUDE_SONNET = claudeModelIds("sonnet", 5, 6);

/** The versions before those, for a catalog or a plan that lacks the current. */
export const PREVIOUS_CLAUDE_OPUS = claudeModelIds("opus", 5, 5);
export const PREVIOUS_CLAUDE_SONNET = claudeModelIds("sonnet", 5, 5);

const CLAUDE_FAMILY_EFFORT = { opus: "medium", sonnet: "high" } as const;
const OTHER_MODEL_EFFORT = "medium";

/** Studio's default reasoning effort for a model, in any of its id forms. */
export function claudeDefaultEffort(modelId: string): "medium" | "high" {
  if (modelId.includes("sonnet")) return CLAUDE_FAMILY_EFFORT.sonnet;
  if (modelId.includes("opus")) return CLAUDE_FAMILY_EFFORT.opus;
  return OTHER_MODEL_EFFORT;
}
