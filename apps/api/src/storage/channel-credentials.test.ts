import { describe, expect, test } from "bun:test";
import { CredentialVault } from "@/encryption/credential-vault";
import { openCredential, sealCredential } from "./channel-credentials";

const vault = new CredentialVault(CredentialVault.generateKey());
const CREDENTIAL = {
  webhook_secret: "whsec_example_0123456789abcdef0123",
  bot_token: "tok_example",
};

describe("a native connection's credential", () => {
  test("comes back as it was saved, and is not stored readable", async () => {
    const sealed = await sealCredential(vault, CREDENTIAL);
    expect(sealed).not.toContain("whsec_example");
    expect(sealed).not.toContain("webhook_secret");
    expect(await openCredential(vault, sealed)).toEqual(CREDENTIAL);
    // A fresh IV each time.
    expect(await sealCredential(vault, CREDENTIAL)).not.toBe(sealed);
  });

  test("fails, never reads as none, under another key or when tampered with", async () => {
    const sealed = await sealCredential(vault, CREDENTIAL);
    const other = new CredentialVault(CredentialVault.generateKey());
    await expect(openCredential(other, sealed)).rejects.toThrow(
      "could not be decrypted",
    );
    const bytes = Buffer.from(sealed, "base64");
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    await expect(
      openCredential(vault, bytes.toString("base64")),
    ).rejects.toThrow("could not be decrypted");
  });

  test("fails when what decrypts is not a credential", async () => {
    for (const value of ["[]", '"x"', '{"bot_token":1}', "{"]) {
      const sealed = await vault.encrypt(value);
      await expect(openCredential(vault, sealed), value).rejects.toThrow();
    }
  });

  test("is refused before encryption when a name or a value is off", async () => {
    const refused: Record<string, string>[] = [
      { "Bot-Token": "x" },
      { "": "x" },
      { bot_token: "" },
      { bot_token: "x".repeat(8193) },
      { webhook_secret: "x".repeat(31) },
    ];
    for (const credential of refused) {
      await expect(sealCredential(vault, credential)).rejects.toThrow();
    }
    // A webhook secret of 32 characters is the shortest taken.
    const shortest = { webhook_secret: "x".repeat(32) };
    expect(
      await openCredential(vault, await sealCredential(vault, shortest)),
    ).toEqual(shortest);
  });
});
