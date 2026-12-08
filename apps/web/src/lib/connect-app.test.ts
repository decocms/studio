import { describe, expect, test } from "bun:test";
import {
  connectAppCallbackPath,
  connectAppScreen,
  whatsAppLink,
} from "./connect-app";

describe("connectAppScreen", () => {
  test("a live link asks to connect, or says why the last try didn't", () => {
    expect(connectAppScreen("ready", undefined)).toBe("ready");
    expect(connectAppScreen("ready", "declined")).toBe("declined");
    expect(connectAppScreen("ready", "failed")).toBe("failed");
    // A forged `?result=connected` on a live link connects nothing.
    expect(connectAppScreen("ready", "connected")).toBe("ready");
  });

  test("a spent link is connected only right after the callback", () => {
    expect(connectAppScreen("used", "connected")).toBe("connected");
    expect(connectAppScreen("used", undefined)).toBe("used");
    expect(connectAppScreen("used", "failed")).toBe("used");
  });

  test("an expired link stays expired", () => {
    expect(connectAppScreen("expired", "connected")).toBe("expired");
    expect(connectAppScreen("expired", undefined)).toBe("expired");
  });
});

describe("whatsAppLink", () => {
  test("a bare number opens the bot's chat", () => {
    expect(whatsAppLink("5511999990000")).toBe("https://wa.me/5511999990000");
  });

  test("anything else is no link", () => {
    for (const phone of [
      null,
      undefined,
      "",
      "+5511999990000",
      "123",
      "javascript:alert(1)",
    ]) {
      expect(whatsAppLink(phone)).toBeNull();
    }
  });
});

describe("connectAppCallbackPath", () => {
  test("a link's attempt goes to the server with its whole query", () => {
    expect(connectAppCallbackPath("?code=abc&state=cac.cac_x.n")).toBe(
      "/api/_connect-app/callback?code=abc&state=cac.cac_x.n",
    );
    expect(
      connectAppCallbackPath("?error=access_denied&state=cac.cac_x.n"),
    ).toBe("/api/_connect-app/callback?error=access_denied&state=cac.cac_x.n");
  });

  test("Studio's own popup OAuth stays with the popup", () => {
    expect(connectAppCallbackPath("?code=abc&state=3f2a-uuid")).toBeNull();
    expect(connectAppCallbackPath("?code=abc")).toBeNull();
    expect(connectAppCallbackPath("")).toBeNull();
  });
});
