import { ChatLayout } from "@/components/chat-layout";
import { ComingSoonPage } from "@/components/coming-soon/coming-soon-page";
import { PlanPage } from "@/components/plan/plan-page";
import { useBoardAiEnabled } from "@/hooks/use-entitlements";

export default function PlanRoute() {
  const enabled = useBoardAiEnabled();
  return (
    <ChatLayout.Content>
      {enabled ? <PlanPage /> : <ComingSoonPage kind="plan" />}
    </ChatLayout.Content>
  );
}
