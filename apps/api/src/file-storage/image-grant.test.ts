import { describe, expect, it } from "bun:test";
import { mintOrgFsImageToken, verifyOrgFsImageToken } from "./image-grant";
import { mintOrgFsUploadToken, verifyOrgFsUploadToken } from "./upload-grant";

describe("org-fs image grant", () => {
  const grant = {
    organizationId: "org_1",
    volume: "uploads",
    path: "editor-images/a.png",
    expiresAt: 2_000_000,
  };
  const token = mintOrgFsImageToken(grant);

  it("round-trips a grant until it expires", () => {
    expect(verifyOrgFsImageToken(token, 1_999_999)).toEqual(grant);
    expect(verifyOrgFsImageToken(token, 2_000_000)).toBeNull();
  });

  /** The token is the image route's only authentication. */
  it("refuses a token whose payload was edited", () => {
    const edited = Buffer.from(
      JSON.stringify({ ...grant, purpose: "org-fs-image", volume: "home" }),
    ).toString("base64url");
    const [, mac] = token.split(".");
    expect(verifyOrgFsImageToken(`${edited}.${mac}`, 0)).toBeNull();
  });

  it("is not an upload grant, nor the other way around", () => {
    const upload = mintOrgFsUploadToken({ ...grant, userId: "user_1" });
    expect(verifyOrgFsImageToken(upload, 0)).toBeNull();
    expect(verifyOrgFsUploadToken(token, 0)).toBeNull();
  });
});
