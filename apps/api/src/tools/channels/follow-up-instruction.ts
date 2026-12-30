/** What the follow-up's run is told, as its automation's message. */
export function followUpInstruction(input: {
  note: string;
  scheduledAt: string;
  when: string;
  connectionId: string;
  conversationId: string;
}): string {
  return [
    `You said you would follow up in a channel conversation ${input.when} (scheduled at ${input.scheduledAt}). What you said you'd bring:`,
    "",
    input.note,
    "",
    `Do it now, in a new message, the way the note says; when it doesn't say, send it with CHANNELS_ACTION_SEND (send_message to conversation ${input.conversationId} through connection ${input.connectionId}). The conversation's latest messages come with this turn. If they show it is no longer wanted, send nothing. On a WhatsApp Cloud API chat more than 24 hours after the person's last message, send_message needs a \`template\` (CHANNELS_ACTION_LIST says when each fits), and the template already greets them.`,
  ].join("\n");
}
