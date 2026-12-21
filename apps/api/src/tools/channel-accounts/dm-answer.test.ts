import { describe, expect, test } from "bun:test";
import { withFinalTextAnswer } from "./dm-channel";

const CHAT = "5511999990000@s.whatsapp.net";

describe("withFinalTextAnswer", () => {
  const send = `CHANNELS_ACTION_SEND {"connection_id": "chan_v", "tool": "send_message", "arguments": {"group_jid": "${CHAT}", "text": …}}`;
  const stored = `Antes. Your final text is what the founder receives: when your turn ends, Studio sends it to this chat, as the instructions say of the bot passing it on. So don't send the answer with send_message: use it only for an image, or for a short note before long work, with ${send}. When there is nothing more to say, end with "[sem-dados]". For an image, depois.`;

  test("tells a stored automation that only tools speak, keeping what a person wrote", () => {
    const now = withFinalTextAnswer(stored, "chan_v", CHAT);
    expect(now).toBe(
      `Antes. Your final text reaches nobody here (unlike what the instructions may say of the bot passing it on): every answer is sent with ${send}. For an image, depois.`,
    );
    expect(withFinalTextAnswer(now, "chan_v", CHAT)).toBe(now);
    expect(withFinalTextAnswer("Responda curto.", "chan_v", CHAT)).toBe(
      "Responda curto.",
    );
  });
});
