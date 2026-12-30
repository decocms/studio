import { describe, expect, test } from "bun:test";
import { buildS3Key } from "../object-storage/key-utils";
import {
  ancestorsOf,
  fsObjectKey,
  fsVolumePrefix,
  isValidVolume,
  normalizeFsPath,
  parseOrgFsKey,
  parentOf,
} from "./org-fs-path";

describe("normalizeFsPath", () => {
  test("strips leading/trailing slashes and dot segments", () => {
    expect(normalizeFsPath("/a/b/")).toBe("a/b");
    expect(normalizeFsPath("./a/./b")).toBe("a/b");
    expect(normalizeFsPath("a//b")).toBe("a/b");
  });

  test("resolves traversal safely (cannot escape root)", () => {
    expect(normalizeFsPath("../../etc/passwd")).toBe("etc/passwd");
    expect(normalizeFsPath("a/../../b")).toBe("b");
    expect(normalizeFsPath("a/b/../c")).toBe("a/c");
  });

  test("normalizes backslashes and decodes percent-encoding", () => {
    expect(normalizeFsPath("a\\b")).toBe("a/b");
    expect(normalizeFsPath("a%2Fb")).toBe("a/b");
  });

  test("root variants collapse to empty string", () => {
    expect(normalizeFsPath("")).toBe("");
    expect(normalizeFsPath("/")).toBe("");
    expect(normalizeFsPath(".")).toBe("");
  });
});

describe("parentOf", () => {
  test("top-level entries have empty parent", () => {
    expect(parentOf("file.txt")).toBe("");
  });

  test("nested entries split on the last slash", () => {
    expect(parentOf("a/b/c.txt")).toBe("a/b");
  });
});

describe("ancestorsOf", () => {
  test("returns top-down dirs excluding root and self", () => {
    expect(ancestorsOf("a/b/c.txt")).toEqual(["a", "a/b"]);
    expect(ancestorsOf("a/file.txt")).toEqual(["a"]);
    expect(ancestorsOf("file.txt")).toEqual([]);
  });
});

describe("key helpers", () => {
  test("object key and volume prefix are namespaced", () => {
    expect(fsObjectKey("skills", "a/b.md")).toBe("_fs/skills/a/b.md");
    expect(fsVolumePrefix("skills")).toBe("_fs/skills/");
  });

  test("an object key names the same file as its path, whatever the name", () => {
    for (const path of [
      "a/b.md",
      "100% linen.png",
      "a%20b.json",
      "a%2Fb.md",
      "a%2520b.json",
    ]) {
      const key = fsObjectKey("home", path);
      expect(buildS3Key("org", key)).toBe(`org/_fs/home/${path}`);
      expect(parseOrgFsKey(key)).toEqual({ volume: "home", path });
    }
  });
});

describe("isValidVolume", () => {
  test("accepts safe names, rejects separators and emptiness", () => {
    expect(isValidVolume("org-skills")).toBe(true);
    expect(isValidVolume("v1.0_test")).toBe(true);
    expect(isValidVolume("")).toBe(false);
    expect(isValidVolume("a/b")).toBe(false);
    expect(isValidVolume("../x")).toBe(false);
  });

  test("rejects '.' and '..' — the regex alone would accept them and let fsObjectKey escape the _fs/ namespace once sanitizeKey collapses the dot segments", () => {
    expect(isValidVolume(".")).toBe(false);
    expect(isValidVolume("..")).toBe(false);
  });
});

describe("parseOrgFsKey", () => {
  test("reads the volume and path however the key is spelled", () => {
    const target = { volume: "home", path: "pages/a.html" };
    expect(parseOrgFsKey("_fs/home/pages/a.html")).toEqual(target);
    expect(parseOrgFsKey("/_fs/home/pages/a.html")).toEqual(target);
    expect(parseOrgFsKey("uploads/../_fs/home/pages/a.html")).toEqual(target);
    expect(parseOrgFsKey("%5Ffs/home/pages/a.html")).toEqual(target);
    expect(parseOrgFsKey("_fs\\home\\pages\\a.html")).toEqual(target);
  });

  test("keeps the namespace itself, with an empty volume and path", () => {
    expect(parseOrgFsKey("_fs")).toEqual({ volume: "", path: "" });
    expect(parseOrgFsKey("_fs/home")).toEqual({ volume: "home", path: "" });
  });

  test("leaves every other key alone", () => {
    expect(parseOrgFsKey("pages/a.html")).toBeNull();
    expect(parseOrgFsKey("chat-uploads/_fs/a")).toBeNull();
    expect(parseOrgFsKey("_fsx/a")).toBeNull();
    expect(parseOrgFsKey("")).toBeNull();
  });
});
