import { describe, expect, it } from "bun:test";
import { withoutSignedImages } from "./image-address";

const STUDIO = "https://studio.example";
/** Its token has both characters that base64url has and base64 doesn't. */
const FILE = { volume: "home", path: "drafts/café ~ 2?.png" };

/** As apps/api/src/core/signed-grant.ts writes it. */
const token = (grant: object) => {
  const payload = Buffer.from(JSON.stringify(grant)).toString("base64url");
  return `${payload}.c2lnbmF0dXJl`;
};

/** The description that a card of the organization `acme` is saved with. */
const saved = (description: string): string => {
  const json = JSON.stringify({ description });
  return JSON.parse(withoutSignedImages(json, STUDIO, "acme")).description;
};

describe("a saved text", () => {
  it("has the own address of an image that another page load showed", () => {
    const text = (address: string) =>
      `![shot](${address})\n![again](${address})\n"${address}".`;
    const signed = `${STUDIO}/api/acme/fs/home/image/${token(FILE)}`;
    expect(saved(text(signed))).toBe(
      text("/api/acme/fs/home/read?path=drafts%2Fcaf%C3%A9+%7E+2%3F.png"),
    );
  });

  it("keeps every other address", () => {
    for (const address of [
      `https://other.example/api/acme/fs/home/image/${token(FILE)}`,
      `${STUDIO}/api/globex/fs/home/image/${token(FILE)}`,
      `${STUDIO}/api/acme/fs/home/upload/${token(FILE)}`,
      `${STUDIO}/api/acme/fs/home/image/${token({ volume: "home" })}`,
      `${STUDIO}/api/acme/fs/home/image/not-a-token.c2ln`,
      "/api/acme/fs/home/read?path=drafts%2Fa.png",
    ]) {
      expect(saved(`![shot](${address})`)).toBe(`![shot](${address})`);
    }
  });
});
