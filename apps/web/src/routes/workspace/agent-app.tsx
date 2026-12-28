import { ChatLayout } from "@/components/chat-layout";
import { getRouteApi } from "@tanstack/react-router";
import { useRouteThreadId } from "@/layouts/thread-route";
import { useTaskMetadata } from "@/layouts/main-panel-tabs/use-task-metadata";
import { AppViewContent } from "@/routes/project-app-view";

const route = getRouteApi(
  "/shell/$org/org-shell/agent-shell/projects/$agentId/apps/$connectionId/$toolName",
);

function AgentAppContent() {
  const { connectionId, toolName } = route.useParams();
  const { args, view } = route.useSearch();
  const threadId = useRouteThreadId();
  const metadata = useTaskMetadata(threadId);
  const expandedTool = metadata?.expanded_tools?.find(
    (tool) => tool.appId === connectionId && tool.toolName === toolName,
  );
  return (
    <AppViewContent
      // A new view remounts the app, so it opens on that section.
      key={`${connectionId}:${toolName}${view ? `:${view}` : ""}`}
      connectionId={connectionId}
      toolName={toolName}
      args={expandedTool?.args}
      searchArgs={args}
      view={view}
    />
  );
}

export default function AgentAppRoute() {
  return (
    <ChatLayout.Content>
      <AgentAppContent />
    </ChatLayout.Content>
  );
}
