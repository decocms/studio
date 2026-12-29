import { describe, expect, it } from "bun:test";
import {
  fileOf,
  isOwnAuthor,
  mergeConversations,
  mergeMessages,
  virtualConversation,
  virtualExternalId,
  virtualFileUrl,
} from "./virtual";

const conversation = (
  connection_id: string,
  id: string,
  last_message_at: string | null,
) => ({ connection_id, id, last_message_at });

describe("mergeConversations", () => {
  it("orders pages by newest activity, never-active last, and cuts at the limit", () => {
    const own = [
      conversation("chan_a", "a1", "2026-11-03T10:00:00.000Z"),
      conversation("chan_a", "a2", "2026-11-01T10:00:00.000Z"),
      conversation("chan_a", "a3", null),
    ];
    const virtual = [
      conversation("chan_v", "v1", "2026-11-02T10:00:00.000Z"),
      conversation("chan_v", "v2", null),
    ];
    const ids = (limit: number) =>
      mergeConversations([own, virtual], limit).map((c) => c.id);
    expect(ids(10)).toEqual(["a1", "v1", "a2", "v2", "a3"]);
    expect(ids(2)).toEqual(["a1", "v1"]);
    expect(mergeConversations([[], []], 5)).toEqual([]);
  });

  it("breaks a tie by connection id, as the list's cursor does", () => {
    const at = "2026-11-03T10:00:00.000Z";
    const merged = mergeConversations(
      [[conversation("chan_a", "x", at)], [conversation("chan_b", "y", at)]],
      10,
    );
    expect(merged.map((c) => c.connection_id)).toEqual(["chan_b", "chan_a"]);
  });

  it("keeps each page's own order within a connection", () => {
    const at = "2026-11-03T10:00:00.000Z";
    const page = [
      conversation("chan_a", "second", at),
      conversation("chan_a", "first", at),
    ];
    expect(mergeConversations([page], 10)).toEqual(page);
  });
});

describe("mergeMessages", () => {
  it("orders results from several places newest first", () => {
    const merged = mergeMessages(
      [
        [
          { ts: "2026-11-03T10:00:00.000Z" },
          { ts: "2026-11-01T10:00:00.000Z" },
        ],
        [{ ts: "2026-11-02T10:00:00.000Z" }],
      ],
      2,
    );
    expect(merged.map((m) => m.ts.slice(8, 10))).toEqual(["03", "02"]);
  });
});

describe("what a virtual connection shows", () => {
  it("stores it under an id that names neither the key nor the origin", () => {
    const id = virtualExternalId("key_1", "chan_origin");
    expect(id).toMatch(/^key_[0-9a-f]{24}$/);
    expect(id).toBe(virtualExternalId("key_1", "chan_origin"));
    expect(id).not.toBe(virtualExternalId("key_2", "chan_origin"));
    expect(id).not.toBe(virtualExternalId("key_1", "chan_other"));
  });

  it("drops the issuing org's labels, visibility and dispatcher from a conversation", () => {
    expect(
      virtualConversation({
        connection_id: "chan_v",
        id: "c1",
        kind: "group",
        title: "Client",
        parent_id: null,
        space: null,
        started_at: null,
        last_message_at: null,
        not_receiving_since: "2026-11-03T10:00:00.000Z",
        visibility: "external",
        external_by_rule: true,
        visibility_by_person: true,
        labels: [
          {
            key_id: "chlk_1",
            key: "account",
            value_id: "chlv_1",
            value: "x",
            source: "manual",
            by_rule: false,
          },
        ],
        dispatcher_enabled: true,
      }),
    ).toMatchObject({
      id: "c1",
      not_receiving_since: "2026-11-03T10:00:00.000Z",
      visibility: "internal",
      external_by_rule: false,
      visibility_by_person: false,
      labels: [],
      dispatcher_enabled: false,
    });
  });

  it("addresses a file under the org and connection that read it", () => {
    expect(
      virtualFileUrl("org one", "chan_v", {
        conversationId: "group@g.us",
        messageId: "m/1",
        path: "channels/media/whatsapp/c/m/0.jpg",
      }),
    ).toBe(
      "/api/org%20one/channels/connections/chan_v/files?conversation=group%40g.us&message=m%2F1&path=channels%2Fmedia%2Fwhatsapp%2Fc%2Fm%2F0.jpg",
    );
  });

  it("takes only a stored file's path for a file", () => {
    expect(fileOf({ path: "channels/media/x/c/m/f", name: "f" })).toEqual({
      path: "channels/media/x/c/m/f",
      rest: { name: "f" },
    });
    expect(fileOf({ path: "elsewhere/f" })).toBeNull();
    expect(fileOf("channels/media/x")).toBeNull();
  });
});

describe("isOwnAuthor", () => {
  it("knows the account by its id on any channel", () => {
    expect(isOwnAuthor("slack", "U0123ABCD", "U0123ABCD")).toBe(true);
    expect(isOwnAuthor("discord", "42", "users/42")).toBe(true);
    expect(isOwnAuthor("slack", "U0123ABCD", "U0999ABCD")).toBe(false);
    expect(isOwnAuthor("whatsapp", null, "5511999990000@s.whatsapp.net")).toBe(
      false,
    );
    expect(isOwnAuthor("whatsapp", "+5511999990000", null)).toBe(false);
  });

  it("knows a WhatsApp account by its phone, with or without a device", () => {
    const account = "+5511999990000";
    for (const author of [
      "5511999990000@s.whatsapp.net",
      "5511999990000:12@s.whatsapp.net",
      "5511999990000",
    ]) {
      expect(isOwnAuthor("whatsapp", account, author)).toBe(true);
    }
    expect(
      isOwnAuthor("whatsapp", account, "5511999990001@s.whatsapp.net"),
    ).toBe(false);
    // An @lid names no phone.
    expect(isOwnAuthor("whatsapp", account, "5511999990000@lid")).toBe(false);
  });

  it("never matches ids of other channels by their digits", () => {
    expect(isOwnAuthor("slack", "+5511999990000", "U5511999990000")).toBe(
      false,
    );
    expect(isOwnAuthor("slack", "T5511999990000", "U5511999990000")).toBe(
      false,
    );
    expect(isOwnAuthor("teams", "5511999990000", "29:5511999990000x")).toBe(
      false,
    );
    expect(isOwnAuthor("whatsapp", "+5511999990000", "U5511999990000")).toBe(
      false,
    );
  });
});
