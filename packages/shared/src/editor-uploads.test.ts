import { describe, expect, it } from "bun:test";
import { newEditorUpload, storedFileOf } from "./editor-uploads";

describe("newEditorUpload", () => {
  it("gives each file a name of its own, with an extension", () => {
    const pasted = { name: "image", type: "image/jpeg" };
    const { dir, name } = newEditorUpload(pasted);
    expect(dir).toBe("editor-images");
    expect(name).toMatch(/^[0-9a-f-]{36}\.jpg$/);
    expect(newEditorUpload(pasted).name).not.toBe(name);
  });

  it("keeps what an editor doesn't preview among the files", () => {
    for (const [name, type] of [
      ["notes.pdf", "application/pdf"],
      ["drawing.svg", "image/svg+xml"],
      ["LICENSE", ""],
    ] as const) {
      expect(newEditorUpload({ name, type }).dir).toBe("editor-files");
    }
  });
});

describe("storedFileOf", () => {
  const studio = "https://studio.example";
  const file = {
    org: "acme",
    volume: "uploads",
    path: "editor-images/a b.png",
  };

  it("reads the file from the address a card has", () => {
    const address = "/api/acme/fs/uploads/read?path=editor-images%2Fa+b.png";
    expect(storedFileOf(address, studio)).toEqual(file);
    expect(storedFileOf(`${studio}${address}`, studio)).toEqual(file);
  });

  it("takes no other address for a stored file", () => {
    for (const address of [
      "https://other.example/api/acme/fs/uploads/read?path=a.png",
      "//other.example/api/acme/fs/uploads/read?path=a.png",
      "/api/acme/fs/uploads/read",
      "/api/acme/fs/uploads/file?path=a.png",
      "/api/acme/fs/uploads/x/read?path=a.png",
      "/api/%E0%A4%A/fs/uploads/read?path=a.png",
      "https://",
    ]) {
      expect(storedFileOf(address, studio)).toBeNull();
    }
  });
});
