import { describe, expect, it } from "bun:test";
import type { JiraStatusChange } from "./client";
import { settle } from "./settle";

const T0 = Date.parse("2026-09-29T12:00:00Z");
const MIN = 60_000;

let nextId = 100;
/** A move into `to` at `at`, from the status the previous move entered. */
function moves(...steps: Array<[at: number, to: string]>): JiraStatusChange[] {
  let from = "Backlog";
  return steps.map(([at, to]) => {
    const change: JiraStatusChange = {
      id: String(nextId++),
      at,
      by: { accountId: "acc-ana", displayName: "Ana" },
      fromId: `s-${from}`,
      from,
      toId: `s-${to}`,
      to,
    };
    from = to;
    return change;
  });
}

/** The webhook asks about the move that turned out to be the latest. */
const latest = (changes: JiraStatusChange[]) => ({
  changeId: changes.at(-1)?.id ?? "",
});

describe("settle", () => {
  it("reacts to a move once the card stayed put, from where it rested", () => {
    const changes = moves([T0, "Doing"], [T0 + 30 * MIN, "Review"]);
    expect(settle(changes, latest(changes))).toMatchObject({
      kind: "moved",
      change: { to: "Review" },
      from: { id: "s-Doing", name: "Doing" },
    });
  });

  /** The drag that went wrong: into Review by mistake, straight back. */
  it("is a no-op when the card went away and back without resting", () => {
    const changes = moves(
      [T0, "Doing"],
      [T0 + 20 * MIN, "Review"],
      [T0 + 20 * MIN + 10_000, "Doing"],
    );
    // The stray drop is superseded; the move back returned to where it was.
    expect(settle(changes, latest(changes.slice(0, 2)))?.kind).toBe(
      "superseded",
    );
    expect(settle(changes, latest(changes))?.kind).toBe("returned");
  });

  it("skips a status the card only passed through on its way", () => {
    const changes = moves(
      [T0, "Doing"],
      [T0 + 20 * MIN, "Review"],
      [T0 + 20 * MIN + 5_000, "QA"],
    );
    expect(settle(changes, latest(changes))).toMatchObject({
      kind: "moved",
      change: { to: "QA" },
      from: { name: "Doing" },
    });
  });

  it("counts the status an issue was created in as rested", () => {
    const changes = moves([T0, "Doing"], [T0 + 10_000, "Review"]);
    expect(settle(changes, latest(changes))).toMatchObject({
      kind: "moved",
      from: { id: "s-Backlog", name: "Backlog" },
    });
  });

  it("compares by name when Jira gave no status ids", () => {
    const changes = moves(
      [T0, "Doing"],
      [T0 + 20 * MIN, "Review"],
      [T0 + 20 * MIN + 10_000, "Doing"],
    ).map((c) => ({ ...c, fromId: null, toId: null }));
    expect(settle(changes, latest(changes))?.kind).toBe("returned");
  });

  it("takes the window from the caller when given", () => {
    const changes = moves([T0, "Doing"], [T0 + 3_000, "Review"]);
    expect(
      settle(changes, { ...latest(changes), windowMs: 2_000 }),
    ).toMatchObject({ from: { name: "Doing" } });
  });

  it("has nothing to say about an issue that never moved", () => {
    expect(settle([], latest([]))).toBeNull();
  });
});
