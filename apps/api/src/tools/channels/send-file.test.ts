import { describe, expect, test } from "bun:test";
import { mintRunScopeGrant } from "@/core/run-scope";
import type { StudioContext } from "@/core/studio-context";
import { OrgFsNotFoundError } from "@/file-storage/org-fs";
import { bindAction } from "./action-binding";
import { fileArguments, homeFilePath, withSentFile } from "./send-file";

const ACCOUNT = "account-1";
const MB = 1024 * 1024;

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const WEBP = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
const GIF = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];

/** `signature` padded with zeros to `size` bytes. */
function bytesOf(signature: number[], size = signature.length + 4) {
  const bytes = new Uint8Array(size);
  bytes.set(signature);
  return bytes;
}

const IMAGE = {
  path: "image_path",
  data: "image",
  type: "mimetype",
  types: ["image/jpeg", "image/png", "image/webp"],
  kinds: "a JPEG, PNG or WebP image",
  maxBytes: 5 * MB,
};

describe("homeFilePath", () => {
  test("takes the sandbox path or a path inside the home folder", () => {
    expect(homeFilePath("/app/org/home/shots/a.png", "image_path")).toBe(
      "shots/a.png",
    );
    expect(homeFilePath("shots/a.png", "image_path")).toBe("shots/a.png");
    expect(homeFilePath("channels/media/whatsapp/g/m.jpg", "image_path")).toBe(
      "channels/media/whatsapp/g/m.jpg",
    );
  });

  test("refuses traversal and anything the filesystem would read differently", () => {
    for (const raw of [
      "",
      "../a.png",
      "shots/../../a.png",
      "/app/org/home/../output/a.png",
      "/app/org/home/../../etc/passwd",
      "./a.png",
      "shots//a.png",
      "shots/",
      "/app/org/home/",
      "%2e%2e/a.png",
      "shots%2Fa.png",
      "shots\\a.png",
      "a\u0000.png",
      `${"a/".repeat(600)}a.png`,
    ]) {
      expect(() => homeFilePath(raw, "image_path"), raw).toThrow(
        "must be a file in the organization's home folder",
      );
    }
  });

  test("refuses every other folder of the sandbox", () => {
    for (const raw of [
      "/app/org/output/a.png",
      "/app/org/.uploads/t/a.png",
      "/app/org/public/core/a.png",
      "/app/org/homework/a.png",
      "/tmp/a.png",
      "/a.png",
    ]) {
      expect(() => homeFilePath(raw, "image_path"), raw).toThrow("home folder");
    }
  });
});

describe("fileArguments", () => {
  test("types the bytes by their content, not their name", () => {
    expect(fileArguments(bytesOf(PNG), IMAGE).mimetype).toBe("image/png");
    expect(fileArguments(bytesOf(JPEG), IMAGE).mimetype).toBe("image/jpeg");
    expect(fileArguments(bytesOf(WEBP), IMAGE).mimetype).toBe("image/webp");
    const bytes = bytesOf(PNG);
    expect(fileArguments(bytes, IMAGE).image).toBe(
      Buffer.from(bytes).toString("base64"),
    );
  });

  test("refuses what the worker doesn't send", () => {
    for (const bytes of [
      bytesOf(GIF),
      new TextEncoder().encode("<svg></svg>"),
      new TextEncoder().encode("not an image"),
      new Uint8Array(0),
    ]) {
      expect(() => fileArguments(bytes, IMAGE)).toThrow(
        "'image_path' is not a JPEG, PNG or WebP image.",
      );
    }
  });

  test("holds the worker's limit as it measures the base64", () => {
    // 3 * ceil(n / 3) is what the worker reads back from the base64.
    expect(() => fileArguments(bytesOf(PNG, 5 * MB - 2), IMAGE)).not.toThrow();
    expect(() => fileArguments(bytesOf(PNG, 5 * MB), IMAGE)).toThrow(
      "'image_path' is larger than 5 MB.",
    );
    expect(() => fileArguments(bytesOf(PNG, 5 * MB + 1), IMAGE)).toThrow(
      "larger than 5 MB",
    );
  });
});

describe("withSentFile", () => {
  type Entry = { kind: "file" | "dir"; size: number };

  /** A context whose home folder holds `files`, read by `userId`. */
  function filesOf(
    files: Record<string, Uint8Array | "dir" | "vanished">,
    {
      canRead = true,
      userId = "user_1",
      orgFs = true,
      apiKeyMetadata = undefined as Record<string, unknown> | undefined,
    } = {},
  ) {
    const reads: string[] = [];
    const ctx = {
      auth: {
        user: { id: userId },
        ...(apiKeyMetadata
          ? {
              apiKey: {
                id: "key_1",
                name: "run",
                userId,
                metadata: apiKeyMetadata,
              },
            }
          : {}),
      },
      organization: { id: "org_example" },
      access: {
        can: async (resource: string) => canRead && resource === "ORG_FS_READ",
      },
      orgFs: orgFs
        ? {
            stat: async (
              volume: string,
              path: string,
            ): Promise<Entry | null> => {
              const file = volume === "home" ? files[path] : undefined;
              if (file === undefined) return null;
              if (file === "dir") return { kind: "dir", size: 0 };
              // The entry is there, its object isn't.
              if (file === "vanished") return { kind: "file", size: 10 };
              return { kind: "file", size: file.byteLength };
            },
            read: async (volume: string, path: string) => {
              reads.push(`${volume}:${path}`);
              const file = files[path];
              if (!(file instanceof Uint8Array)) {
                throw new OrgFsNotFoundError(`No such file: ${path}`);
              }
              return file;
            },
          }
        : null,
    } as unknown as StudioContext;
    return { ctx, reads };
  }

  const sendWith = (args: Record<string, unknown>, share = false) =>
    bindAction(
      "whatsapp",
      "send_message",
      { group_jid: "g1@g.us", ...args },
      ACCOUNT,
      { share },
    );

  test("fills the image and its type from the file, without the path", async () => {
    const png = bytesOf(PNG);
    const { ctx, reads } = filesOf({ "shots/a.png": png });
    const sent = await withSentFile(
      sendWith({ text: "caption", image_path: "/app/org/home/shots/a.png" }),
      ctx,
    );
    expect(sent.arguments).toEqual({
      group_jid: "g1@g.us",
      text: "caption",
      bot: ACCOUNT,
      image: Buffer.from(png).toString("base64"),
      mimetype: "image/png",
    });
    expect(reads).toEqual(["home:shots/a.png"]);
  });

  test("leaves a send without a file as it was", async () => {
    const bound = sendWith({ text: "hi" });
    expect(await withSentFile(bound, null)).toBe(bound);
  });

  test("never takes the caller's own base64, a share key's either", () => {
    const jpeg = Buffer.from(bytesOf(JPEG)).toString("base64");
    for (const share of [false, true]) {
      expect(() =>
        sendWith({ image: jpeg, mimetype: "image/jpeg" }, share),
      ).toThrow("Studio doesn't take 'image' in base64");
    }
  });

  test("reads nothing for a caller whose organization Studio can't tell", async () => {
    await expect(
      withSentFile(sendWith({ image_path: "a.png" }, true), null),
    ).rejects.toThrow("A shared channels key can't send a file");
  });

  test("answers a missing file, a folder and a vanished object alike", async () => {
    const { ctx } = filesOf({ shots: "dir", "gone.png": "vanished" });
    for (const image_path of ["missing.png", "shots", "gone.png"]) {
      await expect(
        withSentFile(sendWith({ image_path }), ctx, 0),
      ).rejects.toThrow("File not found: /app/org/home/");
    }
  });

  test("waits a bounded time for a file the sandbox is still syncing", async () => {
    const png = bytesOf(PNG);
    const files: Record<string, Uint8Array> = {};
    const { ctx } = filesOf(files);
    setTimeout(() => {
      files["late.png"] = png;
    }, 100);
    const sent = await withSentFile(
      sendWith({ image_path: "late.png" }),
      ctx,
      2_000,
    );
    expect(sent.arguments.mimetype).toBe("image/png");

    const start = performance.now();
    await expect(
      withSentFile(sendWith({ image_path: "never.png" }), ctx, 500),
    ).rejects.toThrow(
      "File not found: /app/org/home/never.png. Save it in the home folder first.",
    );
    expect(performance.now() - start).toBeGreaterThanOrEqual(450);
  });

  test("refuses a file of the wrong type or past the limit before sending", async () => {
    const { ctx, reads } = filesOf({
      "fake.png": new TextEncoder().encode("hello"),
      "big.png": bytesOf(PNG, 5 * MB + 1),
    });
    await expect(
      withSentFile(sendWith({ image_path: "fake.png" }), ctx),
    ).rejects.toThrow("is not a JPEG, PNG or WebP image");
    await expect(
      withSentFile(sendWith({ image_path: "big.png" }), ctx),
    ).rejects.toThrow("larger than 5 MB");
    // The size comes from the file's entry: the big one is never read.
    expect(reads).toEqual(["home:fake.png"]);
  });

  test("keeps to the caller's own access", async () => {
    const files = {
      "users/user_2/a.png": bytesOf(PNG),
      "users/user_1/a.png": bytesOf(PNG),
    };
    await expect(
      withSentFile(
        sendWith({ image_path: "users/user_2/a.png" }),
        filesOf(files).ctx,
      ),
    ).rejects.toThrow("another member's folder");
    expect(
      (
        await withSentFile(
          sendWith({ image_path: "users/user_1/a.png" }),
          filesOf(files).ctx,
        )
      ).arguments.mimetype,
    ).toBe("image/png");
    await expect(
      withSentFile(
        sendWith({ image_path: "users/user_1/a.png" }),
        filesOf(files, { canRead: false }).ctx,
      ),
    ).rejects.toThrow("ORG_FS_READ");
    await expect(
      withSentFile(
        sendWith({ image_path: "a.png" }),
        filesOf(files, { orgFs: false }).ctx,
      ),
    ).rejects.toThrow("no organization files");
  });

  // No conversation in the scope, so no channel connection is looked up.
  test("a conversation-scoped run sends nothing from another conversation's folder", async () => {
    const files = {
      "dex/conversations/conn_a~~conv_2/a.png": bytesOf(PNG),
      "charts/a.png": bytesOf(PNG),
    };
    const { ctx, reads } = filesOf(files, {
      apiKeyMetadata: {
        runScope: mintRunScopeGrant(
          { canSend: true },
          "org_example",
          Date.now() + 60_000,
        ),
      },
    });
    await expect(
      withSentFile(
        sendWith({ image_path: "dex/conversations/conn_a~~conv_2/a.png" }),
        ctx,
        0,
      ),
    ).rejects.toThrow("File not found");
    expect(reads).toEqual([]);
    expect(
      (await withSentFile(sendWith({ image_path: "charts/a.png" }), ctx))
        .arguments.mimetype,
    ).toBe("image/png");
  });
});
