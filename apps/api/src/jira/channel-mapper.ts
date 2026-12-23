/**
 * Jira → channel events, for the site's native channel connection.
 *
 * A board is a conversation (`board:<boardId>`), an issue a thread in each
 * board it is on: its root (`issue:<issueId>`, the id since a key changes
 * when the issue moves project), then one message per comment, attachment and
 * tracked field change. Pure: what goes in is what Jira Cloud REST v3 sent,
 * validated here; reading it is `channel-ingest.ts`'s job.
 */

import { z } from "zod";
import { type ChannelEvent, ChannelEventSchema } from "@/storage/channels";
import {
  adfToMarkdown,
  type JiraChannelBoard,
  type JiraChannelIssueRead,
} from "./client";
import { collectWikiMentionAccountIds } from "./wiki-markdown";

type ChannelEventInput = z.input<typeof ChannelEventSchema>;

const BOARD_KINDS = new Set(["scrum", "kanban", "simple"]);

/** Field changes that get a message of their own; the rest only update the root. */
const TRACKED_FIELDS: Record<string, string> = {
  status: "status",
  assignee: "assignee",
  priority: "priority",
  labels: "labels",
  issuetype: "issue type",
  resolution: "resolution",
};

const SPRINT_SCHEMA = "com.pyxis.greenhopper.jira:gh-sprint";

/** The ingestion contract's limits (`storage/channels.ts`). */
const MAX_TEXT = 100_000;
const MAX_LABEL = 1000;
const MAX_LABEL_VALUE = 200;
const MAX_LABELS = 50;
const MAX_MENTIONS = 100;

const boardConversationId = (boardId: string) => `board:${boardId}`;
export const issueThreadId = (issueId: string) => `issue:${issueId}`;
export const commentMessageId = (commentId: string) => `comment:${commentId}`;
export const attachmentMessageId = (attachmentId: string) =>
  `attachment:${attachmentId}`;

const UserSchema = z.object({
  accountId: z.string().min(1),
  displayName: z.string().nullish(),
  emailAddress: z.string().nullish(),
  accountType: z.string().nullish(),
  avatarUrls: z.record(z.string(), z.string()).nullish(),
});

type JiraUser = z.infer<typeof UserSchema>;

/** A user field that is null, absent or unreadable reads as no one. */
const user = UserSchema.nullish().catch(null);

const named = z.object({ name: z.string() }).nullish().catch(null);

const IssueSchema = z.object({
  id: z.string().regex(/^\d+$/),
  key: z.string().min(1),
  fields: z.looseObject({
    summary: z.string().nullish(),
    description: z.unknown(),
    created: z.string(),
    updated: z.string().nullish(),
    project: z.object({ key: z.string() }).nullish().catch(null),
    status: z
      .object({
        name: z.string(),
        statusCategory: z.object({ key: z.string() }).nullish().catch(null),
      })
      .nullish()
      .catch(null),
    assignee: user,
    reporter: user,
    issuetype: named,
    priority: named,
    labels: z.array(z.string()).nullish().catch(null),
    parent: z.object({ key: z.string() }).nullish().catch(null),
    attachment: z.array(z.unknown()).nullish().catch(null),
  }),
  schema: z
    .record(z.string(), z.object({ custom: z.string().nullish() }).loose())
    .nullish()
    .catch(null),
});

const CommentSchema = z.object({
  id: z.string().regex(/^\d+$/),
  author: user,
  body: z.unknown(),
  created: z.string(),
  updated: z.string().nullish(),
  visibility: z.object({ type: z.string() }).loose().nullish().catch(null),
});

const AttachmentSchema = z.object({
  id: z.string().regex(/^\d+$/),
  filename: z.string().min(1),
  author: user,
  created: z.string(),
  size: z.number().int().nonnegative().nullish().catch(null),
  mimeType: z.string().nullish(),
  content: z.string().nullish(),
});

const HistorySchema = z.object({
  id: z.string().regex(/^\d+$/),
  author: user,
  created: z.string(),
  // Read with `own()`: an item's `toString` key would otherwise resolve to
  // Object.prototype's when Jira omits it.
  items: z.array(z.record(z.string(), z.unknown())),
});

const SprintSchema = z.object({
  id: z.number(),
  name: z.string(),
  state: z.string().nullish(),
});

type Comment = z.infer<typeof CommentSchema>;
type Attachment = z.infer<typeof AttachmentSchema>;
type History = z.infer<typeof HistorySchema>;

/** An issue read back from Jira, validated: what the events are made of. */
export interface JiraParsedIssue {
  issue: z.infer<typeof IssueSchema>;
  comments: Comment[];
  attachments: Attachment[];
  changelog: History[];
  /** False when a cap cut the comments short: absent ones aren't deleted. */
  commentsComplete: boolean;
}

/** Items of a list that don't parse are dropped; the issue itself must. */
function parseEach<T>(schema: z.ZodType<T>, values: unknown[]): T[] {
  return values.flatMap((value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

export function parseJiraIssue(read: JiraChannelIssueRead): JiraParsedIssue {
  const issue = IssueSchema.parse(read.issue);
  return {
    issue,
    comments: parseEach(CommentSchema, read.comments),
    attachments: parseEach(AttachmentSchema, issue.fields.attachment ?? []),
    // Oldest first, and once each: the issue's embedded page and the paged
    // endpoint can overlap.
    changelog: [
      ...new Map(
        parseEach(HistorySchema, read.changelog).map((h) => [h.id, h]),
      ).values(),
    ].sort((a, b) => Number(a.id) - Number(b.id)),
    commentsComplete: read.commentsComplete,
  };
}

/** Jira's `2026-08-18T11:15:00.000-0300` as ISO; null when unreadable. */
function stampOf(value: string | null | undefined): string | null {
  if (!value) return null;
  const at = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function own(item: Record<string, unknown>, key: string): string | null {
  const value = Object.hasOwn(item, key) ? item[key] : undefined;
  return typeof value === "string" && value !== "" ? value : null;
}

/** Every account a body mentions, named or not. */
function mentionedIds(body: unknown, into: Set<string>): void {
  if (typeof body === "string") {
    for (const id of collectWikiMentionAccountIds(body)) into.add(id);
    return;
  }
  if (!body || typeof body !== "object") return;
  const node = body as { type?: unknown; attrs?: { id?: unknown } };
  if (node.type === "mention" && typeof node.attrs?.id === "string") {
    if (node.attrs.id) into.add(node.attrs.id);
    return;
  }
  const content = (body as { content?: unknown }).content;
  for (const child of Array.isArray(content) ? content : []) {
    mentionedIds(child, into);
  }
}

function mentionsOf(body: unknown): Set<string> {
  const ids = new Set<string>();
  mentionedIds(body, ids);
  return ids;
}

const mentionsField = (ids: Set<string>) =>
  ids.size ? [...ids].slice(0, MAX_MENTIONS) : undefined;

/**
 * Mentioned accounts whose name a body doesn't carry, for one
 * `JiraUserDirectory` lookup before mapping.
 */
export function unnamedMentionIds(parsed: JiraParsedIssue): string[] {
  const ids = new Set<string>();
  const visit = (body: unknown) => {
    if (typeof body === "string") {
      for (const id of collectWikiMentionAccountIds(body)) ids.add(id);
      return;
    }
    if (!body || typeof body !== "object") return;
    const node = body as {
      type?: unknown;
      attrs?: { id?: unknown; text?: unknown };
      content?: unknown;
    };
    if (node.type === "mention") {
      const text = typeof node.attrs?.text === "string" ? node.attrs.text : "";
      if (typeof node.attrs?.id === "string" && !text.replace(/^@/, "").trim())
        ids.add(node.attrs.id);
      return;
    }
    for (const child of Array.isArray(node.content) ? node.content : []) {
      visit(child);
    }
  };
  visit(parsed.issue.fields.description);
  for (const comment of parsed.comments) {
    if (!comment.visibility) visit(comment.body);
  }
  return [...ids].filter((id) => id !== "");
}

function authorOf(person: JiraUser | null | undefined) {
  return person
    ? {
        author_id: person.accountId,
        ...(person.displayName
          ? { author_name: clip(person.displayName, MAX_LABEL) }
          : {}),
      }
    : {};
}

const personRef = (person: JiraUser | null | undefined) =>
  person
    ? { accountId: person.accountId, displayName: person.displayName ?? null }
    : null;

/** The sprint the issue is in now: the active one, else its latest. */
function currentSprint(parsed: JiraParsedIssue) {
  const { issue } = parsed;
  const fieldId = Object.entries(issue.schema ?? {}).find(
    ([, schema]) => schema.custom === SPRINT_SCHEMA,
  )?.[0];
  if (!fieldId) return null;
  const value = issue.fields[fieldId];
  const sprints = parseEach(SprintSchema, Array.isArray(value) ? value : []);
  const sprint =
    sprints.find((s) => s.state === "active") ?? sprints.at(-1) ?? null;
  return sprint
    ? { id: sprint.id, name: sprint.name, state: sprint.state ?? null }
    : null;
}

/** The tracked items of a changelog entry, and the label each reads under. */
function trackedItems(history: History) {
  return history.items.flatMap((item) => {
    const fieldId = own(item, "fieldId");
    const field = own(item, "field");
    const label =
      (fieldId && Object.hasOwn(TRACKED_FIELDS, fieldId)
        ? TRACKED_FIELDS[fieldId]
        : null) ?? (field?.toLowerCase() === "sprint" ? "sprint" : null);
    return label ? [{ item, label }] : [];
  });
}

function changeLine(item: Record<string, unknown>, label: string): string {
  const from = own(item, "fromString") ?? own(item, "from") ?? "—";
  const to = own(item, "toString") ?? own(item, "to") ?? "—";
  return `${label}: ${from} → ${to}`;
}

/** When the summary or description last changed, past creation. */
function contentEditedAt(parsed: JiraParsedIssue, created: string) {
  let edited: string | null = null;
  for (const history of parsed.changelog) {
    const touches = history.items.some((item) => {
      const fieldId = own(item, "fieldId") ?? own(item, "field");
      return fieldId === "summary" || fieldId === "description";
    });
    const at = touches ? stampOf(history.created) : null;
    if (at && at > created && (!edited || at > edited)) edited = at;
  }
  return edited;
}

/**
 * The issue's messages in one board's conversation: root, comments,
 * attachments, tracked changes. Each restores a message deleted when the
 * issue left the board: it is read from Jira just now, so it is current.
 * A comment someone else wrote that mentions the connection's own account
 * (`ownAccountId`) is addressed to the connection; Jira has no reply to a
 * comment, and the root is addressed to nobody.
 */
export function jiraIssueEvents(
  parsed: JiraParsedIssue,
  opts: {
    siteUrl: string;
    conversationId: string;
    ownAccountId: string | null;
    names?: ReadonlyMap<string, string>;
  },
): ChannelEvent[] {
  const { issue } = parsed;
  const { fields } = issue;
  const conversation_id = opts.conversationId;
  const thread_id = issueThreadId(issue.id);
  const created = stampOf(fields.created);
  if (!created) throw new Error(`Jira issue ${issue.key} has no creation time`);
  const render = (body: unknown) =>
    adfToMarkdown(body, {
      names: opts.names,
      attachments: parsed.attachments,
    }).trim();
  const out: ChannelEventInput[] = [];

  const description = render(fields.description);
  const edited = contentEditedAt(parsed, created);
  out.push({
    type: "message.upsert",
    message: {
      id: thread_id,
      conversation_id,
      thread_id,
      ts: created,
      kind: "issue",
      ...authorOf(fields.reporter),
      text: clip(
        `**${issue.key}** ${fields.summary ?? ""}`.trim() +
          (description ? `\n\n${description}` : ""),
        MAX_TEXT,
      ),
      ...(edited ? { edited_at: edited } : {}),
      mentions: mentionsField(mentionsOf(fields.description)),
      raw: {
        key: issue.key,
        url: `${opts.siteUrl}/browse/${encodeURIComponent(issue.key)}`,
        status: fields.status?.name ?? null,
        statusCategory: fields.status?.statusCategory?.key ?? null,
        assignee: personRef(fields.assignee),
        issuetype: fields.issuetype?.name ?? null,
        priority: fields.priority?.name ?? null,
        labels: fields.labels ?? [],
        sprint: currentSprint(parsed),
        parentKey: fields.parent?.key ?? null,
      },
      restore: true,
    },
  });

  for (const comment of parsed.comments) {
    const ts = stampOf(comment.created);
    if (!ts) continue;
    const updated = stampOf(comment.updated);
    const base = {
      id: commentMessageId(comment.id),
      conversation_id,
      thread_id,
      ts,
      kind: "comment",
      ...authorOf(comment.author),
      ...(updated && updated !== ts ? { edited_at: updated } : {}),
      restore: true,
    };
    // Restricted to a role or group in Jira: kept as a marker, never its words.
    if (comment.visibility) {
      out.push({
        type: "message.upsert",
        message: { ...base, addressed: false, raw: { withheld: true } },
      });
      continue;
    }
    const mentions = mentionsOf(comment.body);
    out.push({
      type: "message.upsert",
      message: {
        ...base,
        text: clip(render(comment.body), MAX_TEXT),
        mentions: mentionsField(mentions),
        addressed:
          opts.ownAccountId !== null &&
          comment.author?.accountId !== opts.ownAccountId &&
          mentions.has(opts.ownAccountId),
      },
    });
  }

  for (const attachment of parsed.attachments) {
    const ts = stampOf(attachment.created);
    if (!ts) continue;
    const id = attachmentMessageId(attachment.id);
    out.push({
      type: "message.upsert",
      message: {
        id,
        conversation_id,
        thread_id,
        ts,
        kind: "attachment",
        ...authorOf(attachment.author),
        attachments: [
          {
            name: clip(attachment.filename, MAX_LABEL),
            ...(attachment.mimeType
              ? { type: clip(attachment.mimeType, MAX_LABEL) }
              : {}),
            ...(attachment.size != null ? { size: attachment.size } : {}),
            ...(attachment.content && attachment.content.length <= 4000
              ? { url: attachment.content }
              : {}),
            media: {
              status: "pending",
              conversation_id,
              message_id: id,
            },
          },
        ],
        restore: true,
      },
    });
  }

  for (const history of parsed.changelog) {
    const items = trackedItems(history);
    const ts = stampOf(history.created);
    if (items.length === 0 || !ts) continue;
    out.push({
      type: "message.upsert",
      message: {
        id: `change:${history.id}`,
        conversation_id,
        thread_id,
        ts,
        kind: "event",
        ...authorOf(history.author),
        text: clip(
          items.map(({ item, label }) => changeLine(item, label)).join("\n"),
          MAX_TEXT,
        ),
        raw: { items: items.map(({ item }) => item) },
        restore: true,
      },
    });
  }

  return z.array(ChannelEventSchema).parse(out);
}

/**
 * Everyone the issue shows: reporter, assignee, and the authors of its
 * comments, attachments and changes, once each.
 */
export function jiraPeopleEvents(parsed: JiraParsedIssue): ChannelEvent[] {
  const people = new Map<string, JiraUser>();
  const add = (person: JiraUser | null | undefined) => {
    if (!person) return;
    const seen = people.get(person.accountId);
    // The same account shows up with more or less of itself in each place.
    people.set(person.accountId, {
      accountId: person.accountId,
      displayName: person.displayName || seen?.displayName,
      emailAddress: person.emailAddress || seen?.emailAddress,
      accountType: person.accountType || seen?.accountType,
      avatarUrls: person.avatarUrls ?? seen?.avatarUrls,
    });
  };
  add(parsed.issue.fields.reporter);
  add(parsed.issue.fields.assignee);
  for (const comment of parsed.comments) add(comment.author);
  for (const attachment of parsed.attachments) add(attachment.author);
  for (const history of parsed.changelog) add(history.author);
  const out: ChannelEventInput[] = [...people.values()].map((person) => {
    const avatarUrl = person.avatarUrls?.["48x48"];
    return {
      type: "person.upsert",
      person: {
        id: person.accountId,
        ...(person.displayName
          ? { name: clip(person.displayName, MAX_LABEL) }
          : {}),
        // Jira sends it only when the account's privacy settings allow.
        ...(person.emailAddress && person.emailAddress.length <= MAX_LABEL
          ? { email: person.emailAddress }
          : {}),
        raw: {
          accountType: person.accountType ?? null,
          ...(avatarUrl ? { avatarUrl } : {}),
        },
      },
    };
  });
  return z.array(ChannelEventSchema).parse(out);
}

/**
 * The board as its conversation. `scopeJqlAt` dates the scope so ingestion
 * knows when to read it again. `cursor`, how far the backfill and the sweep
 * read (`channel-sync.ts`), is carried over: the event replaces `raw` whole.
 */
export function boardConversationEvent(
  site: { host: string },
  board: JiraChannelBoard,
  at: Date,
  cursor?: unknown,
): ChannelEvent {
  const labels = [
    { key: "jira_site", value: site.host },
    ...board.projectKeys.map((key) => ({ key: "jira_project", value: key })),
  ]
    .filter((label) => label.value.length <= MAX_LABEL_VALUE)
    .slice(0, MAX_LABELS);
  const event: ChannelEventInput = {
    type: "conversation.upsert",
    conversation: {
      id: boardConversationId(board.id),
      kind: BOARD_KINDS.has(board.type) ? board.type : "unknown",
      title: clip(board.name, MAX_LABEL),
      ...(board.projectKey ? { space: clip(board.projectKey, MAX_LABEL) } : {}),
      raw: {
        boardId: board.id,
        type: board.type,
        filterId: board.filterId,
        scopeJql: board.scopeJql,
        scopeJqlAt: at.toISOString(),
        projectKeys: board.projectKeys,
        columns: board.columns,
        ...(cursor && typeof cursor === "object" ? { cursor } : {}),
      },
      labels,
    },
  };
  return ChannelEventSchema.parse(event);
}
