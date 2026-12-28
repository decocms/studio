import { describe, expect, test } from "bun:test";
import { currentDmInstructions, dmInstructions } from "./dm-channel";

const CHAT = "5511999990000@s.whatsapp.net";

describe("currentDmInstructions", () => {
  const send = `CHANNELS_ACTION_SEND {"connection_id": "chan_v", "tool": "send_message", "arguments": {"group_jid": "${CHAT}", "text": …}}`;
  const stored = `Antes. Your final text is what the founder receives: when your turn ends, Studio sends it to this chat, as the instructions say of the bot passing it on. So don't send the answer with send_message: use it only for an image, or for a short note before long work, with ${send}. When there is nothing more to say, end with "[sem-dados]". For an image, depois.`;

  test("tells a stored automation that only tools speak, keeping what a person wrote", () => {
    const now = currentDmInstructions(stored, "chan_v", CHAT);
    expect(now).toBe(
      `Antes. Your final text reaches nobody here (unlike what the instructions may say of the bot passing it on): every answer is sent with ${send}. For an image, depois.`,
    );
    expect(currentDmInstructions(now, "chan_v", CHAT)).toBe(now);
    expect(currentDmInstructions("Responda curto.", "chan_v", CHAT)).toBe(
      "Responda curto.",
    );
  });

  test("tells a stored automation that Studio sends Dex's instructions, not to read them again by the day", () => {
    const url =
      "https://studio.decocms.com/api/decocms/fs/home/read?path=dex-startups%2Fprompt.md";
    const day = `Antes.\n\nHow to behave: Dex's instructions for founders, which deco's team edits in Studio's Library. When this conversation doesn't have them yet, or its copy was read on an earlier day, read them: curl -s "${url}". Then follow them.\n\nDepois.`;
    const now = currentDmInstructions(day, "chan_v", CHAT);
    expect(now).not.toContain("earlier day");
    expect(now).toContain('a message that starts with "Current instructions"');
    expect(now).toContain(
      `Only when the conversation has none, read them: curl -s "${url}"`,
    );
    expect(now.startsWith("Antes.\n\nHow to behave:")).toBe(true);
    expect(now.endsWith("Then follow them.\n\nDepois.")).toBe(true);
    expect(currentDmInstructions(now, "chan_v", CHAT)).toBe(now);
    // What a new chat is told already says so.
    const [system] = JSON.parse(dmInstructions("chan_v", CHAT));
    expect(system.parts[0].text).toContain("Current instructions");
    expect(system.parts[0].text).not.toContain("earlier day");
  });
});
