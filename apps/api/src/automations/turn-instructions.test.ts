import { describe, expect, test } from "bun:test";
import {
  carriedInstructions,
  type InstructionFile,
  instructionsHash,
  instructionsTurn,
} from "./turn-instructions";

/** A file whose reads are counted. */
const file = (
  path: string,
  version: string,
  text = `text of ${path}`,
  size = text.length,
) => {
  const reads = { count: 0 };
  const f: InstructionFile = {
    path,
    version,
    size,
    read: async () => {
      reads.count++;
      return text;
    },
  };
  return { f, reads };
};

const textOf = (turn: Awaited<ReturnType<typeof instructionsTurn>>) =>
  turn?.parts[0]?.type === "text" ? turn.parts[0].text : "";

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

  test("a file over the cap is left out whole and never read, and the rest go once", async () => {
    const big = file("big.md", "v1", "big", 500_000_000);
    const small = file("small.md", "v1");
    const turn = await instructionsTurn([big.f, small.f], null);
    expect(textOf(turn)).toContain("text of small.md");
    expect(textOf(turn)).not.toContain("big.md");
    expect(big.reads.count).toBe(0);
    expect(
      await instructionsTurn([big.f, small.f], turn?.hash ?? null),
    ).toBeNull();
    expect(await instructionsTurn([big.f], null)).toBeNull();
  });

  test("files past the total cap are left out", async () => {
    const files = ["a.md", "b.md", "c.md"].map(
      (path) => file(path, "v1", `text of ${path}`, 90_000).f,
    );
    const text = textOf(await instructionsTurn(files, null));
    expect(text).toContain("text of a.md");
    expect(text).toContain("text of b.md");
    expect(text).not.toContain("c.md");
  });

  test("a file that can't be read is left out, the rest go once, and it goes when it can be", async () => {
    const good = file("good.md", "v1").f;
    const bad = file("bad.md", "v1").f;
    const broken = {
      ...bad,
      read: async () => {
        throw new Error("no such object");
      },
    };
    const turn = await instructionsTurn([good, broken], null);
    expect(textOf(turn)).toContain("text of good.md");
    expect(textOf(turn)).not.toContain("bad.md");
    const carried = turn?.hash ?? null;
    expect(await instructionsTurn([good, broken], carried)).toBeNull();
    expect(textOf(await instructionsTurn([good, bad], carried))).toContain(
      "text of bad.md",
    );
    expect(await instructionsTurn([broken], null)).toBeNull();
  });
});

describe("carriedInstructions", () => {
  const carrier = (messageId: string, hash: string, read = false) => ({
    messageId,
    hash,
    read,
  });

  test("the newest version read, or still to be answered; not a failed run's", () => {
    const carriers = [carrier("m-3", "v3"), carrier("m-2", "v2", true)];
    expect(carriedInstructions(carriers, [])).toBe("v2");
    expect(carriedInstructions(carriers, ["m-3"])).toBe("v3");
    expect(carriedInstructions(carriers, ["m-3:retry-1"])).toBe("v3");
    expect(carriedInstructions(carriers, ["m-30"])).toBe("v2");
    expect(carriedInstructions([carrier("m-1", "v1")], [])).toBeNull();
  });
});
