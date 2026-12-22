import { describe, expect, test } from "bun:test";
import {
  type InstructionFile,
  instructionsHash,
  instructionsTurn,
} from "./turn-instructions";

/** A file whose reads are counted. */
const file = (path: string, version: string, text = `text of ${path}`) => {
  const reads = { count: 0 };
  const f: InstructionFile = {
    path,
    version,
    read: async () => {
      reads.count++;
      return text;
    },
  };
  return { f, reads };
};

describe("instructionsTurn", () => {
  test("adds nothing without files", async () => {
    expect(await instructionsTurn([], null)).toBeNull();
    expect(await instructionsTurn([], "abc")).toBeNull();
  });

  test("a thread without a version gets every file, in order, each named", async () => {
    const prompt = file("dex/prompt.md", "v1", "Seja breve.");
    const skill = file("dex/skill.md", "v1", "Use a prévia.");
    const turn = await instructionsTurn([prompt.f, skill.f], null);
    expect(turn?.hash).toBe(instructionsHash([prompt.f, skill.f]));
    expect(turn?.parts).toHaveLength(1);
    const text = turn?.parts[0]?.type === "text" ? turn.parts[0].text : "";
    expect(text.startsWith("Current instructions.")).toBe(true);
    expect(text).toContain(
      "--- BEGIN dex/prompt.md ---\nSeja breve.\n--- END dex/prompt.md ---",
    );
    expect(text.indexOf("dex/prompt.md")).toBeLessThan(
      text.indexOf("dex/skill.md"),
    );
  });

  test("the version the thread carries adds nothing and reads no file", async () => {
    const prompt = file("dex/prompt.md", "v1");
    const carried = instructionsHash([prompt.f]);
    expect(await instructionsTurn([prompt.f], carried)).toBeNull();
    expect(prompt.reads.count).toBe(0);
  });

  test("a change to any file, or a file added or gone, is a new version", async () => {
    const a1 = file("a.md", "v1").f;
    const a2 = file("a.md", "v2").f;
    const b = file("b.md", "v1").f;
    const versions = new Set([
      instructionsHash([a1]),
      instructionsHash([a2]),
      instructionsHash([a1, b]),
      instructionsHash([b]),
    ]);
    expect(versions.size).toBe(4);
    expect(
      await instructionsTurn([a2, b], instructionsHash([a1, b])),
    ).not.toBeNull();
  });

  test("an oversized file is cut", async () => {
    const big = file("big.md", "v1", "x".repeat(150_000));
    const turn = await instructionsTurn([big.f], null);
    const text = turn?.parts[0]?.type === "text" ? turn.parts[0].text : "";
    expect(text.length).toBeLessThan(101_000);
    expect(text).toContain("[cut: the file goes on past 100000 characters]");
  });
});
