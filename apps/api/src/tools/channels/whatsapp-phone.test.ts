import { describe, expect, test } from "bun:test";
import { SIMULATED_CHAT, whatsappPhone } from "./whatsapp-phone";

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

describe("a simulated founder's chat", () => {
  test("is a phone nobody has: 5500 and 8 or 9 digits", () => {
    for (const phone of ["550000000001", "5500900000001"]) {
      expect(SIMULATED_CHAT.exec(`${phone}@s.whatsapp.net`)?.[1]).toBe(phone);
    }
  });

  test("is no other phone, and no other kind of chat", () => {
    for (const id of [
      "15550000001@s.whatsapp.net",
      "5511000000001@s.whatsapp.net",
      "55000000001@s.whatsapp.net",
      "55000000000001@s.whatsapp.net",
      "+550000000001@s.whatsapp.net",
      "550000000001:12@s.whatsapp.net",
      "550000000001@g.us",
      "550000000001@lid",
      "550000000001",
    ]) {
      expect(SIMULATED_CHAT.test(id), id).toBe(false);
    }
  });
});
