import { describe, expect, it } from "bun:test";
import { boardsForMove, parseWebhookTransition } from "./trigger";

describe("parseWebhookTransition", () => {
  const updated = (items: Array<{ field: string; toString?: string }>) => ({
    webhookEvent: "jira:issue_updated",
    issue: { id: "10001", key: "EX-7" },
    changelog: { id: "5001", items },
  });

  it("reads the status an issue landed in, with the transition's identity", () => {
    expect(
      parseWebhookTransition(
        updated([
          { field: "assignee", toString: "Ana" },
          { field: "status", toString: "Doing" },
        ]),
      ),
    ).toEqual({
      issueId: "10001",
      issueKey: "EX-7",
      toStatus: "Doing",
      changelogId: "5001",
    });
  });

  /** Jira sends ids as numbers in some payloads and strings in others. */
  it("accepts numeric ids", () => {
    const payload = updated([{ field: "status", toString: "Doing" }]);
    const numeric = {
      ...payload,
      issue: { ...payload.issue, id: 10001 },
      changelog: { ...payload.changelog, id: 5001 },
    };
    expect(parseWebhookTransition(numeric)?.changelogId).toBe("5001");
  });

  it("is null for an update that did not touch the status", () => {
    expect(
      parseWebhookTransition(updated([{ field: "summary", toString: "x" }])),
    ).toBeNull();
  });

  it("is null for other events and for garbage", () => {
    expect(
      parseWebhookTransition({
        ...updated([]),
        webhookEvent: "comment_created",
      }),
    ).toBeNull();
    for (const bad of [
      null,
      "x",
      1,
      {},
      { webhookEvent: "jira:issue_updated" },
    ]) {
      expect(parseWebhookTransition(bad)).toBeNull();
    }
  });
});

describe("boardsForMove", () => {
  const integration = { connectionId: "chan_site", boardId: "42" };
  const trigger = (
    id: string,
    connection: string | null,
    conversation: string | null,
  ) => ({
    id,
    channel_connection_id: connection,
    channel_conversation_id: conversation,
  });
  const onA = trigger("a", "chan_site", "board:42");
  const onB = trigger("b", "chan_site", "board:7");
  const ids = (boards: ReturnType<typeof boardsForMove<typeof onA>>) =>
    boards.map((b) => ({
      board: b.board,
      triggers: b.triggers.map((t) => t.id),
      checkIssue: b.checkIssue,
    }));

  it("sweeping board A evaluates A's trigger and not B's", () => {
    expect(ids(boardsForMove([onA, onB], integration, "42"))).toEqual([
      { board: "42", triggers: ["a"], checkIssue: false },
    ]);
    expect(ids(boardsForMove([onA, onB], integration, "7"))).toEqual([
      { board: "7", triggers: ["b"], checkIssue: false },
    ]);
  });

  it("checks each board for the issue when the webhook does not say where it moved", () => {
    expect(ids(boardsForMove([onA, onB], integration))).toEqual([
      { board: "42", triggers: ["a"], checkIssue: true },
      { board: "7", triggers: ["b"], checkIssue: true },
    ]);
  });

  it("fires a trigger with no channel on the integration's board, unchecked, as before", () => {
    const legacy = trigger("legacy", null, null);
    expect(ids(boardsForMove([legacy], integration))).toEqual([
      { board: "42", triggers: ["legacy"], checkIssue: false },
    ]);
    expect(ids(boardsForMove([legacy], integration, "42"))).toEqual([
      { board: "42", triggers: ["legacy"], checkIssue: false },
    ]);
    // An integration with no board: still evaluated, nowhere to check.
    expect(
      ids(boardsForMove([legacy], { connectionId: null, boardId: null })),
    ).toEqual([{ board: null, triggers: ["legacy"], checkIssue: false }]);
  });

  it("leaves out triggers of another connection", () => {
    const elsewhere = trigger("elsewhere", "chan_other", "board:42");
    expect(ids(boardsForMove([onA, elsewhere], integration))).toEqual([
      { board: "42", triggers: ["a"], checkIssue: true },
    ]);
  });
});
