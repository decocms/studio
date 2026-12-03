import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { normalizeFsPath } from "@/file-storage/org-fs-path";
import { channelPathSegment, channelSourceSegment } from "./channel-fs-path";

describe("channelPathSegment", () => {
  test("keeps plain ids and escapes every other byte as ~XX", () => {
    expect(channelPathSegment("U0123_abc-9.x")).toBe("U0123_abc-9.x");
    expect(channelPathSegment("users/42")).toBe("users~2F42");
    expect(channelPathSegment("120363000000000001@g.us")).toBe(
      "120363000000000001~40g.us",
    );
    expect(channelPathSegment("a b%2Fc~d")).toBe("a~20b~252Fc~7Ed");
    expect(channelPathSegment("joão")).toBe("jo~C3~A3o");
  });

  test("never yields a dot segment, a hidden file or an empty one", () => {
    expect(channelPathSegment("")).toBeNull();
    expect(channelPathSegment(".")).toBe("~2E");
    expect(channelPathSegment("..")).toBe("~2E.");
    expect(channelPathSegment(".env")).toBe("~2Eenv");
  });

  test("survives the org filesystem's own normalization as one segment", () => {
    for (const id of ["../../etc", "a/b", "a%2Fb", "a\\b", "%2e%2e", "a\0b"]) {
      const segment = channelPathSegment(id);
      expect(segment).not.toBeNull();
      expect(normalizeFsPath(`channels/x/${segment}`)).toBe(
        `channels/x/${segment}`,
      );
    }
  });

  test("an id too long for a segment becomes its hash", () => {
    const id = "x".repeat(201);
    expect(channelPathSegment("x".repeat(200))).toBe("x".repeat(200));
    expect(channelPathSegment(id)).toBe(
      `~h${createHash("sha256").update(id).digest("hex")}`,
    );
    // Escapes count towards the length.
    expect(channelPathSegment("/".repeat(67))).toMatch(/^~h[0-9a-f]{64}$/);
  });
});

describe("channelSourceSegment", () => {
  test("a channel's name is a segment as it is, or not one at all", () => {
    expect(channelSourceSegment("whatsapp")).toBe("whatsapp");
    expect(channelSourceSegment("g-chat_2")).toBe("g-chat_2");
    for (const bad of ["", "WhatsApp", "a/b", "..", "a".repeat(65)]) {
      expect(channelSourceSegment(bad)).toBeNull();
    }
  });
});
