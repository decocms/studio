/**
 * The status change a Jira webhook delivery reports, read off the payload
 * alone. A leaf module: the Jira channel provider reads it too, and
 * `trigger.ts` imports much of the app.
 */

/** A status change the webhook reported. Only its identity: what the change
 *  amounts to is read back from the issue's history once it has settled. */
export interface IssueTransition {
  issueId: string;
  issueKey: string;
  /** The status NAME the issue landed in, for logs; a rule reacts to where
   *  the issue rests, which a later drop may change. */
  toStatus: string;
  /** Jira's id for this changelog entry: the transition's identity. */
  changelogId: string;
}

/**
 * The status change a Jira webhook payload reports, or null when the event is
 * not one (a comment, a field edit, an unrelated event type).
 */
export function parseWebhookTransition(
  payload: unknown,
): IssueTransition | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as {
    webhookEvent?: unknown;
    issue?: { id?: unknown; key?: unknown };
    changelog?: {
      id?: unknown;
      items?: Array<{ field?: unknown; toString?: unknown }>;
    };
  };
  if (p.webhookEvent !== "jira:issue_updated") return null;
  const issueId = p.issue?.id;
  const issueKey = p.issue?.key;
  const changelogId = p.changelog?.id;
  if (
    (typeof issueId !== "string" && typeof issueId !== "number") ||
    typeof issueKey !== "string" ||
    (typeof changelogId !== "string" && typeof changelogId !== "number")
  ) {
    return null;
  }
  const status = p.changelog?.items?.find((item) => item.field === "status");
  if (!status || typeof status.toString !== "string") return null;
  return {
    issueId: String(issueId),
    issueKey,
    toStatus: status.toString,
    changelogId: String(changelogId),
  };
}
