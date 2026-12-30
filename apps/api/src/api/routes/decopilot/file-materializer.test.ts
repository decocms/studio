import { describe, expect, it } from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import { fsObjectKey, normalizeFsPath } from "@/file-storage/org-fs-path";
import { buildS3Key } from "@/object-storage/key-utils";
import {
  collectStudioStorageKeys,
  MAX_STORAGE_KEYS,
  resolveArgsStorageRefs,
  resolveStorageRefs,
  uploadFileParts,
} from "./file-materializer";
import { parseStudioStorageKey } from "./studio-storage-uri";
import type { ChatMessage } from "./types";

describe("uploadFileParts", () => {
  it("points an attachment at the file it was stored as, whatever the name", async () => {
    for (const filename of ["notes.txt", "100% linen.txt", "my%20notes.txt"]) {
      let stored = "";
      const ctx = {
        organization: { id: "org-1", slug: "acme" },
        orgFs: {
          write: async (volume: string, path: string) => {
            stored = fsObjectKey(volume, normalizeFsPath(path));
          },
        },
      } as unknown as StudioContext;
      const url = "data:text/plain;base64,aGk=";
      const part = { type: "file", mediaType: "text/plain", filename, url };
      const [message] = await uploadFileParts(
        [{ id: "msg-1", role: "user", parts: [part] }] as ChatMessage[],
        ctx,
        { threadId: "thrd_1" },
      );
      const file = message?.parts.find((p) => p.type === "file");
      const key = parseStudioStorageKey(file?.url ?? "");
      expect(buildS3Key("org-1", key ?? "")).toBe(buildS3Key("org-1", stored));
    }
  });
});

describe("studio-storage references", () => {
  it("resolves only the files the caller may read", async () => {
    const ctx = {
      auth: { user: { id: "user-1" } },
      organization: { id: "org-1", slug: "acme" },
      objectStorage: {
        presignedGetUrl: async (key: string) => `https://files.test/${key}`,
      },
    } as unknown as StudioContext;
    const ref = (path: string) => `studio-storage://_fs/${path}`;
    const signed = (path: string) => `https://files.test/_fs/${path}`;
    const own = "home/users/user-1/a.png";
    const shared = "uploads/thrd_1/a.png";
    const other = "home/users/user-2/a.png";
    const refs = [ref(own), ref(shared), ref(other)];
    const resolved = [signed(own), signed(shared), ref(other)];

    expect(await resolveArgsStorageRefs({ refs }, ctx)).toEqual({
      refs: resolved,
    });
    const parts = (urls: string[]) =>
      urls.map((url) => ({ type: "file", mediaType: "image/png", url }));
    const [message] = await resolveStorageRefs(
      [{ id: "msg-1", role: "user", parts: parts(refs) }] as ChatMessage[],
      ctx,
    );
    expect(message).toMatchObject({ parts: parts(resolved) });

    // A run without a person still opens the shared ones.
    expect(
      await resolveArgsStorageRefs({ refs }, { ...ctx, auth: {} } as never),
    ).toEqual({ refs: [ref(own), signed(shared), ref(other)] });
  });
});

describe("collectStudioStorageKeys", () => {
  it("collects every key in a nested tool-call args tree", () => {
    const out = new Set<string>();
    collectStudioStorageKeys(
      {
        a: "studio-storage://one",
        nested: { b: ["studio-storage://two", "plain text"] },
      },
      out,
    );
    expect([...out]).toEqual(["one", "two"]);
  });

  it("caps the number of keys collected from a single string", () => {
    const padded = Array.from(
      { length: MAX_STORAGE_KEYS + 50 },
      (_, i) => `studio-storage://key-${i}`,
    ).join(" ");
    const out = new Set<string>();
    collectStudioStorageKeys(padded, out);
    expect(out.size).toBe(MAX_STORAGE_KEYS);
  });

  it("caps the number of keys collected across many args fields", () => {
    const args: Record<string, string> = {};
    for (let i = 0; i < MAX_STORAGE_KEYS + 50; i++) {
      args[`field${i}`] = `studio-storage://key-${i}`;
    }
    const out = new Set<string>();
    collectStudioStorageKeys(args, out);
    expect(out.size).toBe(MAX_STORAGE_KEYS);
  });
});
