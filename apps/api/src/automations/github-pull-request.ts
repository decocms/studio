/**
 * The `github_pull_request` starter: a pull request event on one of the org's
 * repositories, read from the GitHub App webhook Studio receives itself
 * (`/api/_github/webhook`). It needs no GitHub MCP connection.
 *
 * A trigger keeps the event in `event_type` and the repository in `params` as
 * `{"repo":"owner/name"}`: the names and the payload shape (`event`, `repo`,
 * `action`, `payload`, ...) are the ones the legacy GitHub MCP's `event`
 * triggers use, so moving one over keeps its event type, params and prompt.
 *
 * `merged` is not a GitHub action: it is a `closed` whose pull request was
 * merged. Such a delivery answers both `closed` and `merged` triggers.
 *
 * A trigger fires only in an org that has the repository among its
 * `repositories`; the webhook is instance-wide, and naming a repository in a
 * trigger's params does not by itself grant its events.
 */

import { z } from "zod";

export const GITHUB_PULL_REQUEST_EVENTS = [
  "github.pull_request.opened",
  "github.pull_request.reopened",
  "github.pull_request.synchronize",
  "github.pull_request.ready_for_review",
  "github.pull_request.closed",
  "github.pull_request.merged",
] as const;

export const GithubPullRequestEventSchema = z.enum(GITHUB_PULL_REQUEST_EVENTS);

export type GithubPullRequestEventType =
  (typeof GITHUB_PULL_REQUEST_EVENTS)[number];

/** Where the trigger card says it came from. */
export const GITHUB_PULL_REQUEST_SOURCE = "github";

export interface GithubPullRequestDelivery {
  /** `owner/name`, as GitHub spells it. */
  repo: string;
  /** Lowercased host of the repository, for the `repositories` lookup. */
  host: string;
  events: { type: GithubPullRequestEventType; data: Record<string, unknown> }[];
}

/** The GitHub actions behind those events; `merged` is not one. */
const ACTIONS = new Set([
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
  "closed",
]);

/**
 * The starter events a `pull_request` delivery stands for; null for an action
 * no starter watches (labeled, edited, review_requested, ...) or a payload
 * without a repository. Pure, so the payload shapes are unit-tested.
 */
export function githubPullRequestDelivery(
  payload: unknown,
): GithubPullRequestDelivery | null {
  const body = payload as {
    action?: unknown;
    repository?: { full_name?: unknown; html_url?: unknown };
    pull_request?: { merged?: unknown };
    sender?: { login?: unknown };
  } | null;
  const action = body?.action;
  const repo = body?.repository?.full_name;
  if (typeof action !== "string" || !ACTIONS.has(action)) return null;
  if (typeof repo !== "string" || !repo.includes("/")) return null;

  const types: GithubPullRequestEventType[] = [
    `github.pull_request.${action}` as GithubPullRequestEventType,
  ];
  if (action === "closed" && body?.pull_request?.merged === true) {
    types.push("github.pull_request.merged");
  }
  const sender = body?.sender?.login;
  return {
    repo,
    host: hostOf(body?.repository?.html_url),
    events: types.map((type) => ({
      type,
      data: {
        event: type,
        subject: repo,
        sender: typeof sender === "string" ? sender : undefined,
        repo,
        repository: repo,
        action,
        payload,
      },
    })),
  };
}

function hostOf(url: unknown): string {
  if (typeof url === "string") {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      // Fall through to the default.
    }
  }
  return "github.com";
}

/** Whether a trigger's params name `repo`. GitHub keeps a repository's
 *  case, people may not. */
export function triggerWatchesRepo(
  params: string | null,
  repo: string,
): boolean {
  if (!params) return false;
  try {
    const parsed = JSON.parse(params) as { repo?: unknown };
    return (
      typeof parsed?.repo === "string" &&
      parsed.repo.toLowerCase() === repo.toLowerCase()
    );
  } catch {
    return false;
  }
}
