import { selectsCodexForChats } from "@decocms/shared/harness/codex-models";
import { useQuery } from "@tanstack/react-query";
import { useHostedAiProviderKeys } from "@/hooks/collections/use-ai-providers";
import {
  useOrgFlag,
  useSandboxOnlyChats,
} from "@/hooks/use-organization-settings";
import { authClient } from "@/lib/auth-client";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";

/** The harness the server pins on the user's next new chat (`sandboxChatHarness`). */
export function useNewChatHarness(): "decopilot" | "claude-code" | "codex" {
  const sandboxOnlyChats = useSandboxOnlyChats();
  const codexChats = useOrgFlag("chat_harness_codex");
  const allKeys = useHostedAiProviderKeys();
  const { org } = useProjectContext();
  const { data: session } = authClient.useSession();
  const userId = session?.user.id ?? "";
  const studio = useStudioTools();
  const hasCodexKey = allKeys.some((key) =>
    selectsCodexForChats(key.providerId),
  );
  const subscription = useQuery({
    queryKey: KEYS.codexSubscription(org.id, userId),
    queryFn: () => studio.call("CODEX_SUBSCRIPTION_STATUS", {}),
    enabled: sandboxOnlyChats && !(codexChats && hasCodexKey),
  });
  // Without the org flag, a Claude Code plan (own Claude or Copilot, or a
  // Copilot plan another member shared) keeps the member on Claude Code.
  const planCheck = sandboxOnlyChats && !codexChats;
  const claudePlan = useQuery({
    queryKey: KEYS.claudeSubscription(org.id, userId),
    queryFn: () => studio.call("CLAUDE_SUBSCRIPTION_STATUS", {}),
    enabled: planCheck,
  });
  const copilot = useQuery({
    queryKey: KEYS.githubCopilot(org.id),
    queryFn: () => studio.call("GITHUB_COPILOT_STATUS", {}),
    enabled: planCheck,
  });
  if (!sandboxOnlyChats) return "decopilot";
  const linkedChatGpt = subscription.data?.connected === true;
  if (codexChats) {
    return hasCodexKey || linkedChatGpt ? "codex" : "claude-code";
  }
  // Codex only once both plan reads say there is no Claude Code plan.
  const noClaudeCodePlan =
    claudePlan.data?.connected === false &&
    copilot.data?.connected === false &&
    !copilot.data?.orgShare;
  return linkedChatGpt && noClaudeCodePlan ? "codex" : "claude-code";
}
