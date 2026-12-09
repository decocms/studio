import { describe, expect, test } from "bun:test";
import {
  channelAccountEmail,
  isBotEmail,
  isReservedBotEmail,
} from "./bot-account";

describe("channelAccountEmail", () => {
  test("names one address per channel account, outside the bot domain", () => {
    const email = channelAccountEmail("whatsapp", "5511999999999");
    expect(email).toBe("whatsapp.5511999999999@channels.deco.bot");
    expect(isBotEmail(email)).toBe(false);
    expect(channelAccountEmail("slack", "5511999999999")).not.toBe(email);
  });
});

describe("isBotEmail", () => {
  test("matches the bot domain, ignoring case and surrounding space", () => {
    expect(isBotEmail("dex@deco.bot")).toBe(true);
    expect(isBotEmail("  Dex@Deco.BOT ")).toBe(true);
  });

  test("rejects other domains, subdomains and look-alikes", () => {
    expect(isBotEmail("dex@deco.cx")).toBe(false);
    expect(isBotEmail("dex@sub.deco.bot")).toBe(false);
    expect(isBotEmail("dex@notdeco.bot")).toBe(false);
    expect(isBotEmail("dex@deco.bot.example.test")).toBe(false);
    expect(isBotEmail("deco.bot@example.test")).toBe(false);
  });

  test("rejects malformed and missing values", () => {
    expect(isBotEmail("@deco.bot")).toBe(false);
    expect(isBotEmail("a@b@deco.bot")).toBe(false);
    expect(isBotEmail("deco.bot")).toBe(false);
    expect(isBotEmail("")).toBe(false);
    expect(isBotEmail(null)).toBe(false);
    expect(isBotEmail(undefined)).toBe(false);
  });
});

describe("isReservedBotEmail", () => {
  test("matches provisional addresses and any other bot subdomain", () => {
    expect(
      isReservedBotEmail(channelAccountEmail("whatsapp", "5511999999999")),
    ).toBe(true);
    expect(isReservedBotEmail("  X@Channels.Deco.BOT ")).toBe(true);
    expect(isReservedBotEmail("x@other.deco.bot")).toBe(true);
  });

  test("leaves Dex, other domains and look-alikes alone", () => {
    expect(isReservedBotEmail("dex@deco.bot")).toBe(false);
    expect(isReservedBotEmail("x@notdeco.bot")).toBe(false);
    expect(isReservedBotEmail("x@channels.deco.bot.example.test")).toBe(false);
    expect(isReservedBotEmail("@channels.deco.bot")).toBe(false);
    expect(isReservedBotEmail(null)).toBe(false);
  });
});
