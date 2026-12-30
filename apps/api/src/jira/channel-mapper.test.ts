import { describe, expect, it } from "bun:test";
import {
  boardConversationEvent,
  jiraIssueEvents,
  jiraPeopleEvents,
  parseJiraIssue,
  unnamedMentionIds,
} from "./channel-mapper";
import type { JiraChannelIssueRead } from "./client";
import fixture from "./fixtures/channel-issue.json";

const read = () => structuredClone(fixture) as JiraChannelIssueRead;
const SITE = "https://example.atlassian.net";
/** The connection's own account. */
const OWN = "acc-bot";
const at = (iso: string) => new Date(iso);

describe("jiraIssueEvents", () => {
  it("maps an issue's root, comments, attachments and tracked changes", () => {
    const events = jiraIssueEvents(parseJiraIssue(read()), {
      siteUrl: SITE,
      conversationId: "board:42",
      ownAccountId: OWN,
    });
    const thread = { conversation_id: "board:42", thread_id: "issue:10001" };
    expect(events).toEqual([
      {
        type: "message.upsert",
        message: {
          id: "issue:10001",
          ...thread,
          ts: at("2026-11-02T12:00:00.000Z"),
          kind: "issue",
          author_id: "acc-ana",
          author_name: "Ana Souza",
          text: "**EX-1** Checkout fails on retry\n\nRetrying **twice** fails, see @Bea Lima\n\n[attachment: screen.png]",
          // The description changed after creation; the story points didn't count.
          edited_at: at("2026-11-02T15:00:00.000Z"),
          mentions: ["acc-bea"],
          raw: {
            key: "EX-1",
            url: "https://example.atlassian.net/browse/EX-1",
            status: "In Progress",
            statusCategory: "indeterminate",
            assignee: { accountId: "acc-bea", displayName: "Bea Lima" },
            issuetype: "Story",
            priority: "Medium",
            labels: ["backend"],
            sprint: { id: 7, name: "Sprint 7", state: "active" },
            parentKey: "EX-0",
          },
          restore: true,
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "comment:40001",
          ...thread,
          ts: at("2026-11-02T13:00:00.000Z"),
          kind: "comment",
          author_id: "acc-bea",
          author_name: "Bea Lima",
          edited_at: at("2026-11-02T13:30:00.000Z"),
          text: "@Ana Souza fixed in `retry.ts`",
          mentions: ["acc-ana"],
          addressed: false,
          restore: true,
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "comment:40002",
          ...thread,
          ts: at("2026-11-02T14:00:00.000Z"),
          kind: "comment",
          author_id: "acc-cid",
          author_name: "Cid Rocha",
          addressed: false,
          raw: { withheld: true },
          restore: true,
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "attachment:20001",
          ...thread,
          ts: at("2026-11-02T12:05:00.000Z"),
          kind: "attachment",
          author_id: "acc-bea",
          author_name: "Bea Lima",
          attachments: [
            {
              name: "screen.png",
              type: "image/png",
              size: 1234,
              url: "https://example.atlassian.net/rest/api/3/attachment/content/20001",
              media: {
                status: "pending",
                conversation_id: "board:42",
                message_id: "attachment:20001",
              },
            },
          ],
          restore: true,
        },
      },
      {
        type: "message.upsert",
        message: {
          id: "change:30001",
          ...thread,
          ts: at("2026-11-02T12:30:00.000Z"),
          kind: "event",
          author_id: "acc-ana",
          author_name: "Ana Souza",
          text: "status: To Do → In Progress\nassignee: — → Bea Lima",
          raw: { items: fixture.changelog[1]?.items },
          restore: true,
        },
      },
    ]);
  });

  it("never keeps a restricted comment's words or mentions", () => {
    const input = read();
    const restricted = input.comments[1] as Record<string, unknown>;
    restricted.body = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "mention", attrs: { id: "acc-secret" } }],
        },
      ],
    };
    const parsed = parseJiraIssue(input);
    const comment = jiraIssueEvents(parsed, {
      siteUrl: SITE,
      conversationId: "board:42",
      ownAccountId: OWN,
    }).find(
      (e) => e.type === "message.upsert" && e.message.id === "comment:40002",
    );
    expect(JSON.stringify(comment)).not.toContain("acc-secret");
    // Nor asks Jira for the name of someone only it mentions.
    expect(unnamedMentionIds(parsed)).toEqual([]);
  });

  it("addresses a comment to the connection when someone else mentions its account", () => {
    const mention = (id: string) => ({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "mention", attrs: { id, text: "@Bot" } },
            { type: "text", text: " please look" },
          ],
        },
      ],
    });
    const input = read();
    (input.issue as { fields: { description: unknown } }).fields.description =
      mention(OWN);
    const [byBea, restricted] = input.comments as Record<string, unknown>[];
    byBea!.body = mention(OWN);
    restricted!.body = mention(OWN);
    input.comments.push({
      id: "40003",
      author: { accountId: OWN, displayName: "Bot" },
      body: mention(OWN),
      created: "2026-11-02T12:00:00.000-0300",
    });
    const addressed = jiraIssueEvents(parseJiraIssue(input), {
      siteUrl: SITE,
      conversationId: "board:42",
      ownAccountId: OWN,
    }).flatMap((e) =>
      e.type === "message.upsert"
        ? [[e.message.id, e.message.addressed ?? null]]
        : [],
    );
    expect(addressed).toEqual([
      // The issue is addressed to nobody, even when it mentions the account.
      ["issue:10001", null],
      ["comment:40001", true],
      // Restricted: its words, and who it mentions, aren't kept.
      ["comment:40002", false],
      // The account's own.
      ["comment:40003", false],
      ["attachment:20001", null],
      ["change:30001", null],
    ]);
  });

  it("names a mention the body doesn't, from the directory", () => {
    const input = read();
    (input.comments[0] as { body: unknown }).body = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "mention", attrs: { id: "acc-dan" } }],
        },
      ],
    };
    const parsed = parseJiraIssue(input);
    expect(unnamedMentionIds(parsed)).toEqual(["acc-dan"]);
    const comment = jiraIssueEvents(parsed, {
      siteUrl: SITE,
      conversationId: "board:42",
      ownAccountId: OWN,
      names: new Map([["acc-dan", "Dan"]]),
    }).find(
      (e) => e.type === "message.upsert" && e.message.id === "comment:40001",
    );
    expect(comment?.type === "message.upsert" && comment.message.text).toBe(
      "@Dan",
    );
  });

  it("drops items that don't parse, and refuses an issue that doesn't", () => {
    const input = read();
    input.comments.push({ id: "not-a-number" }, null);
    input.changelog.push({ id: "30004", created: "x", items: "nope" });
    const parsed = parseJiraIssue(input);
    expect(parsed.comments.map((c) => c.id)).toEqual(["40001", "40002"]);
    expect(parsed.changelog.map((h) => h.id)).toEqual([
      "30001",
      "30002",
      "30003",
    ]);
    expect(() =>
      parseJiraIssue({ ...input, issue: { id: "10001", key: "EX-1" } }),
    ).toThrow();
  });

  it("clips a description past the ingestion limit instead of failing", () => {
    const input = read();
    (input.issue as { fields: { description: unknown } }).fields.description =
      "x".repeat(150_000);
    const [root] = jiraIssueEvents(parseJiraIssue(input), {
      siteUrl: SITE,
      conversationId: "board:42",
      ownAccountId: OWN,
    });
    expect(root?.type === "message.upsert" && root.message.text?.length).toBe(
      100_000,
    );
  });
});

describe("jiraPeopleEvents", () => {
  it("upserts everyone the issue shows, once each, merging what each place says", () => {
    expect(jiraPeopleEvents(parseJiraIssue(read()))).toEqual([
      {
        type: "person.upsert",
        person: {
          id: "acc-ana",
          name: "Ana Souza",
          raw: {
            accountType: "atlassian",
            avatarUrl: "https://avatar-management.example.net/acc-ana/48",
          },
        },
      },
      {
        type: "person.upsert",
        person: {
          id: "acc-bea",
          name: "Bea Lima",
          email: "bea@example.com",
          raw: {
            accountType: "atlassian",
            avatarUrl: "https://avatar-management.example.net/acc-bea/48",
          },
        },
      },
      {
        type: "person.upsert",
        person: {
          id: "acc-cid",
          name: "Cid Rocha",
          raw: { accountType: "customer" },
        },
      },
      {
        type: "person.upsert",
        person: {
          id: "acc-bot",
          name: "Automation",
          raw: { accountType: "app" },
        },
      },
    ]);
  });
});

describe("boardConversationEvent", () => {
  it("keeps the board's scope, projects and columns, and labels the site and projects", () => {
    expect(
      boardConversationEvent(
        { host: "example.atlassian.net" },
        {
          id: "42",
          name: "Example board",
          type: "scrum",
          projectKey: "EX",
          filterId: "77",
          scopeJql: 'project = "EX"',
          projectKeys: ["EX", "OPS"],
          columns: [{ name: "To Do", statusIds: ["10000"] }],
        },
        at("2026-11-02T12:00:00.000Z"),
      ),
    ).toEqual({
      type: "conversation.upsert",
      conversation: {
        id: "board:42",
        kind: "scrum",
        title: "Example board",
        space: "EX",
        raw: {
          boardId: "42",
          type: "scrum",
          filterId: "77",
          scopeJql: 'project = "EX"',
          scopeJqlAt: "2026-11-02T12:00:00.000Z",
          projectKeys: ["EX", "OPS"],
          columns: [{ name: "To Do", statusIds: ["10000"] }],
        },
        labels: [
          { key: "jira_site", value: "example.atlassian.net" },
          { key: "jira_project", value: "EX" },
          { key: "jira_project", value: "OPS" },
        ],
      },
    });
  });

  it("reads a board type it doesn't know as unknown, keeping what is stored", () => {
    const event = boardConversationEvent(
      { host: "example.atlassian.net" },
      {
        id: "42",
        name: "B",
        type: "other",
        projectKey: null,
        filterId: null,
        scopeJql: 'project = "EX"',
        projectKeys: [],
        columns: [],
      },
      new Date(),
    );
    expect(
      event.type === "conversation.upsert" && event.conversation.kind,
    ).toBe("unknown");
  });
});
