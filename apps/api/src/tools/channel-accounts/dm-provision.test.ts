import { describe, expect, it } from "bun:test";
import { APIError } from "better-auth/api";
import type { InsertedMessage } from "@/storage/channels";
import { dmFoundersOf, provisionNeverPasses } from "./dm-provision";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");

const message = (
  id: string,
  extra: Partial<InsertedMessage> = {},
): InsertedMessage => ({
  connectionId: "conn_number",
  conversationId: "15550000001@s.whatsapp.net",
  externalId: id,
  ts: new Date(NOW - 5_000),
  threadId: null,
  authorId: "person-1",
  authorName: "Ana",
  kind: null,
  text: "oi",
  replyTo: null,
  mentions: [],
  addressedConnectionId: "conn_number",
  ...extra,
});

describe("dmFoundersOf", () => {
  it("takes each phone that wrote the number, once, from its earliest message", () => {
    expect(
      dmFoundersOf(
        "whatsapp",
        [
          message("m-1"),
          message("m-2", { ts: new Date(NOW - 60_000) }),
          message("m-3", {
            conversationId: "15550000002@s.whatsapp.net",
            authorId: null,
            authorName: null,
          }),
        ],
        NOW,
      ),
    ).toEqual([
      {
        account: { channel: "whatsapp", accountId: "15550000001" },
        connectionId: "conn_number",
        authorId: "person-1",
        authorName: "Ana",
        since: NOW - 60_000,
      },
      {
        account: { channel: "whatsapp", accountId: "15550000002" },
        connectionId: "conn_number",
        authorId: null,
        authorName: null,
        since: NOW - 5_000,
      },
    ]);
  });

  it("reads a date a recorded step gave back as text", () => {
    const ts = new Date(NOW - 5_000).toISOString() as unknown as Date;
    expect(
      dmFoundersOf("whatsapp", [message("m-1", { ts })], NOW)[0]?.since,
    ).toBe(NOW - 5_000);
  });

  it("takes none from the number's own message, a gone one, a group, a chat with no phone, or an old one", () => {
    expect(
      dmFoundersOf(
        "whatsapp",
        [
          message("m-1", { addressedConnectionId: null }),
          message("m-2", { gone: true }),
          message("m-3", { conversationId: "120363000000000001@g.us" }),
          message("m-4", { conversationId: "123456789012345@lid" }),
          message("m-5", { conversationId: "+15550000001@s.whatsapp.net" }),
          // A backfill's.
          message("m-6", { ts: new Date(NOW - 2 * 60 * 60_000) }),
        ],
        NOW,
      ),
    ).toEqual([]);
  });

  it("takes none from another source", () => {
    expect(dmFoundersOf("telegram", [message("m-1")], NOW)).toEqual([]);
  });
});

describe("provisionNeverPasses", () => {
  it("gives up on no Dex, a taken address or a second org refused, and tries anything else again", () => {
    const named = (name: string) =>
      Object.assign(new Error(name), { name }) as Error;
    expect(provisionNeverPasses(named("DexUserMissingError"))).toBe(true);
    expect(provisionNeverPasses(named("ChannelAccountEmailTakenError"))).toBe(
      true,
    );
    expect(provisionNeverPasses(new APIError("FORBIDDEN"))).toBe(true);
    // A slug already taken: the next try makes another.
    expect(provisionNeverPasses(new APIError("BAD_REQUEST"))).toBe(false);
    expect(provisionNeverPasses(new Error("connection reset"))).toBe(false);
    expect(provisionNeverPasses("DexUserMissingError")).toBe(false);
  });
});
