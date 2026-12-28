import { describe, expect, it } from "bun:test";
import { parseChannelWebhook } from "./dbos-jira-channel";

describe("parseChannelWebhook", () => {
  const issue = { id: "10001", key: "EX-1" };

  it("re-reads the issue for every create or update", () => {
    for (const webhookEvent of [
      "jira:issue_created",
      "jira:issue_updated",
      "comment_created",
      "comment_updated",
      "attachment_created",
    ]) {
      expect(
        parseChannelWebhook({ webhookEvent, issue }),
        webhookEvent,
      ).toEqual({ kind: "issue", issueId: "10001" });
    }
    // An attachment payload may name its issue only on the attachment.
    expect(
      parseChannelWebhook({
        webhookEvent: "attachment_created",
        attachment: { id: 20001, issueId: 10001 },
      }),
    ).toEqual({ kind: "issue", issueId: "10001" });
  });

  it("deletes the issue's threads, or the one message, on a delete", () => {
    expect(
      parseChannelWebhook({ webhookEvent: "jira:issue_deleted", issue }),
    ).toEqual({ kind: "issue_deleted", issueId: "10001" });
    expect(
      parseChannelWebhook({
        webhookEvent: "comment_deleted",
        issue,
        comment: { id: "40001" },
      }),
    ).toEqual({
      kind: "message_deleted",
      messageId: "comment:40001",
      issueId: "10001",
    });
    expect(
      parseChannelWebhook({
        webhookEvent: "attachment_deleted",
        attachment: { id: "20001" },
      }),
    ).toEqual({
      kind: "message_deleted",
      messageId: "attachment:20001",
      issueId: null,
    });
  });

  it("ignores other events, and ids that aren't Jira's numeric ones", () => {
    expect(parseChannelWebhook({ webhookEvent: "sprint_started" })).toBeNull();
    expect(
      parseChannelWebhook({
        webhookEvent: "jira:issue_updated",
        issue: { id: "10001 OR 1=1" },
      }),
    ).toBeNull();
    expect(
      parseChannelWebhook({
        webhookEvent: "comment_deleted",
        comment: { id: "../x" },
      }),
    ).toBeNull();
    expect(parseChannelWebhook(null)).toBeNull();
    expect(parseChannelWebhook("jira:issue_updated")).toBeNull();
  });
});
