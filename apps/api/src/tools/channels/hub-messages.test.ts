import { describe, expect, test } from "bun:test";
import { hubHoldsMessage } from "./hub-messages";

describe("hubHoldsMessage", () => {
  const target = {
    source: "whatsapp",
    account: "account-1",
    conversationId: "g1@g.us",
    messageId: "m1",
  };

  test("asks for the message in that conversation of the account's own hub connection", async () => {
    const asked: { text: string; values: unknown[] }[] = [];
    const pool = {
      query: async (text: string, values: unknown[]) => {
        asked.push({ text, values });
        return { rows: [{ "?column?": 1 }] };
      },
    };
    expect(
      await hubHoldsMessage(
        pool as unknown as Parameters<typeof hubHoldsMessage>[0],
        target,
      ),
    ).toBe(true);
    expect(asked[0]?.values).toEqual(["whatsapp:account-1", "g1@g.us", "m1"]);
    // Never a personal conversation or message, nor a deleted one.
    expect(asked[0]?.text).toContain("c.personal_owner IS NULL");
    expect(asked[0]?.text).toContain("m.personal_owner IS NULL");
    expect(asked[0]?.text).toContain("m.deleted_at IS NULL");
  });

  test("holds nothing the hub doesn't answer with", async () => {
    const pool = { query: async () => ({ rows: [] }) };
    expect(
      await hubHoldsMessage(
        pool as unknown as Parameters<typeof hubHoldsMessage>[0],
        target,
      ),
    ).toBe(false);
  });
});
