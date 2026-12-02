import { describe, expect, test } from "bun:test";
import { isBotEmail } from "./bot-account";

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
