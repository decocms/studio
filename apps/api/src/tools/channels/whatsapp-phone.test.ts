import { describe, expect, test } from "bun:test";
import { whatsappPhone } from "./whatsapp-phone";

describe("the phone in a WhatsApp id", () => {
  test("from an account id or a user's jid, with or without a device", () => {
    for (const id of [
      "15550000001",
      "+15550000001",
      "15550000001@s.whatsapp.net",
      "15550000001:12@s.whatsapp.net",
      "15550000001_1@s.whatsapp.net",
      "15550000001@c.us",
      "15550000001@hosted",
    ]) {
      expect(whatsappPhone(id), id).toBe("15550000001");
    }
  });

  test("none in any other id", () => {
    for (const id of [
      null,
      "",
      "15550000001@lid",
      "15550000001@hosted.lid",
      "15550000001@g.us",
      "U15550000001",
      "123",
    ]) {
      expect(whatsappPhone(id), String(id)).toBeNull();
    }
  });
});
