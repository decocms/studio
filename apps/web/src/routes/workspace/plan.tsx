import { ChatLayout } from "@/components/chat-layout";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon-page";
import { PlanPage } from "@/components/plan/plan-page";
import { useAiServiceEnabled } from "@/hooks/collections/use-ai-providers";

export default function PlanRoute() {
  const enabled = useAiServiceEnabled();
  return (
    <ChatLayout.Content>
      {enabled ? <PlanPage /> : <ComingSoonPage kind="plan" />}
    </ChatLayout.Content>
  );
}
