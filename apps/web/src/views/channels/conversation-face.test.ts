import { describe, expect, test } from "bun:test";
import { conversationPhoto, conversationTitle } from "./conversation-face.ts";

describe("conversationTitle", () => {
  test("takes what the server shows, then the title, then the id", () => {
    expect(
      conversationTitle(
        { title: null, display_title: "Ana Example" },
        "spaces/dm-1",
      ),
    ).toBe("Ana Example");
    expect(conversationTitle({ title: "Design" }, "spaces/s")).toBe("Design");
    expect(conversationTitle(undefined, "spaces/dm-1")).toBe("spaces/dm-1");
  });
});

describe("conversationPhoto", () => {
  test("loads an org file through the home volume", () => {
    expect(
      conversationPhoto(
        { display_avatar_path: "channels/avatars/gchat/users~2F200" },
        "acme",
      ),
    ).toBe(
      "/api/acme/fs/home/read?path=channels%2Favatars%2Fgchat%2Fusers~2F200",
    );
  });

  test("takes a virtual connection's address as it is, and nothing without one", () => {
    expect(
      conversationPhoto(
        { display_avatar_path: null, display_avatar_url: "/api/acme/x" },
        "acme",
      ),
    ).toBe("/api/acme/x");
    expect(conversationPhoto({}, "acme")).toBeUndefined();
  });
});
