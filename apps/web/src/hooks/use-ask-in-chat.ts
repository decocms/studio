import { useChatStream } from "@/components/chat/context";
import { usePanelActions } from "@/layouts/shell-layout";

/**
 * Hands a prompt to the chat beside the page, opening it. Returns false when
 * the chat drops it because the previous message is still being sent.
 */
export function useAskInChat() {
  const { sendMessage, isSendInFlight } = useChatStream();
  const { openSidePanel } = usePanelActions();
  return (text: string) => {
    openSidePanel();
    const accepted = !isSendInFlight();
    void sendMessage({ parts: [{ type: "text", text }] });
    return accepted;
  };
}
