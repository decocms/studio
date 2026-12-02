import { describe, expect, it } from "bun:test";
import { mintOrgFsUploadToken } from "@/file-storage/upload-grant";
import { mintConnectToken, verifyConnectToken } from "./connect-token";

describe("channels connect token", () => {
  const grant = {
    organizationId: "org_example",
    userId: "user_1",
    source: "whatsapp",
    account: "n_abc123",
    handle: "5511999999999",
    expiresAt: 2_000_000,
  };
  const caller = { organizationId: "org_example", userId: "user_1" };

  it("round-trips for the organization and person it was minted for", () => {
    expect(
      verifyConnectToken(mintConnectToken(grant), caller, 1_000_000),
    ).toEqual(grant);
  });

  it("refuses another organization", () => {
    expect(
      verifyConnectToken(
        mintConnectToken(grant),
        { ...caller, organizationId: "org_other" },
        1_000_000,
      ),
    ).toBeNull();
  });

  it("refuses another person in the same organization", () => {
    expect(
      verifyConnectToken(
        mintConnectToken(grant),
        { ...caller, userId: "user_2" },
        1_000_000,
      ),
    ).toBeNull();
  });

  it("refuses an expired token", () => {
    expect(
      verifyConnectToken(mintConnectToken(grant), caller, 2_000_000),
    ).toBeNull();
  });

  it("refuses a token whose account was edited", () => {
    const [, mac] = mintConnectToken(grant).split(".");
    const edited = Buffer.from(
      JSON.stringify({
        ...grant,
        purpose: "channels-connect",
        account: "n_other",
      }),
    ).toString("base64url");
    expect(
      verifyConnectToken(`${edited}.${mac}`, caller, 1_000_000),
    ).toBeNull();
  });

  it("refuses another grant type signed with the same key", () => {
    const upload = mintOrgFsUploadToken({
      organizationId: "org_example",
      volume: "home",
      path: "a.txt",
      userId: "user_1",
      expiresAt: 2_000_000,
    });
    expect(verifyConnectToken(upload, caller, 1_000_000)).toBeNull();
  });

  it("refuses garbage", () => {
    expect(verifyConnectToken("", caller, 0)).toBeNull();
    expect(verifyConnectToken("not-a-token", caller, 0)).toBeNull();
  });
});
