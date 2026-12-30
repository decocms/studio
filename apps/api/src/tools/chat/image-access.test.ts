import { describe, expect, it } from "bun:test";
import { ForbiddenError } from "@/core/access-control";
import { requireImageAccess } from "./image-access";
import { chatToolContext } from "./test-helpers";

/** Asks as `user_1`, the test context's person. */
const check = (...uris: string[]) =>
  requireImageAccess(
    chatToolContext(),
    uris.map((uri) => ({ uri })),
  );

describe("requireImageAccess", () => {
  it.each([
    "studio-storage://_fs/home/users/user_1/photo.png",
    "studio-storage://_fs/home/brand/logo.png",
    "studio-storage://_fs/uploads/thrd_1/photo.png",
    "studio-storage://_fs/outputs/thrd_1/photo.png",
    "studio-storage://generated-images/photo.png",
    "https://studio.example/api/acme/files/_fs/home/users/user_1/photo.png",
    "https://shop.example/photo.png",
    "data:image/png;base64,iVBORw0KGgo=",
  ])("accepts %s", (uri) => {
    expect(() => check(uri)).not.toThrow();
  });

  it.each([
    "studio-storage://_fs/home/users/user_2/photo.png",
    "studio-storage://_fs%2Fhome%2Fusers%2Fuser_2%2Fphoto.png",
    "mesh-storage://_fs/home/users/user_2/photo.png",
    "/api/acme/files/_fs/home/users/user_2/photo.png",
    "https://studio.example/api/acme/files/_fs/home/users/user_2/photo.png?v=1",
  ])("refuses %s, in another member's folder", (uri) => {
    const asked = () => check("studio-storage://generated-images/a.png", uri);
    expect(asked).toThrow(ForbiddenError);
    expect(asked).toThrow("Image 2 is in another member's folder");
  });

  it("accepts a call without images", () => {
    expect(() =>
      requireImageAccess(chatToolContext(), undefined),
    ).not.toThrow();
  });
});
