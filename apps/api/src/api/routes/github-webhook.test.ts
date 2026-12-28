import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import type { AutomationEventDispatcher } from "@/automations/automation-event-dispatcher";
import type { GithubPullRequestDelivery } from "@/automations/github-pull-request";
import {
  createGithubWebhookRoutes,
  type GithubWebhookDeps,
  prRefsFromGithubEvent,
  verifyGithubSignature,
} from "./github-webhook";

const SECRET = "s3cret";
const BODY = JSON.stringify({ ref: "refs/heads/main" });
const VALID = `sha256=${new Bun.CryptoHasher("sha256", SECRET).update(BODY).digest("hex")}`;

describe("verifyGithubSignature", () => {
  it("accepts a signature over the exact bytes", () => {
    expect(verifyGithubSignature(BODY, VALID, SECRET)).toBe(true);
  });

  it("rejects a body that changed by one byte", () => {
    expect(verifyGithubSignature(`${BODY} `, VALID, SECRET)).toBe(false);
  });

  it("rejects the wrong secret", () => {
    expect(verifyGithubSignature(BODY, VALID, "other")).toBe(false);
  });

  it("rejects a missing, unprefixed, or short header", () => {
    expect(verifyGithubSignature(BODY, undefined, SECRET)).toBe(false);
    expect(
      verifyGithubSignature(BODY, VALID.slice("sha256=".length), SECRET),
    ).toBe(false);
    expect(verifyGithubSignature(BODY, "sha256=abc", SECRET)).toBe(false);
  });
});

describe("prRefsFromGithubEvent", () => {
  const repository = { name: "storefront", owner: { login: "deco-cx" } };

  it("reads every PR a check suite belongs to, deduped", () => {
    expect(
      prRefsFromGithubEvent("check_suite", {
        action: "completed",
        repository,
        check_suite: { pull_requests: [{ number: 7 }, { number: 7 }] },
      }),
    ).toEqual([{ repoOwner: "deco-cx", repoName: "storefront", number: 7 }]);
  });

  it("ignores a check suite that has not finished", () => {
    // Every refresh is an uncached provider read, and a suite fires on
    // `requested`/`rerequested` too — both of which only say "pending", which
    // is already what the card shows.
    for (const action of ["requested", "rerequested", undefined]) {
      expect(
        prRefsFromGithubEvent("check_suite", {
          action,
          repository,
          check_suite: { pull_requests: [{ number: 7 }] },
        }),
      ).toEqual([]);
    }
  });

  it("reads a PR comment but not an issue comment", () => {
    const issue = { number: 12, pull_request: { url: "https://api/pulls/12" } };
    expect(
      prRefsFromGithubEvent("issue_comment", { repository, issue }),
    ).toEqual([{ repoOwner: "deco-cx", repoName: "storefront", number: 12 }]);
    // No `pull_request` key — a comment on a plain issue names no PR.
    expect(
      prRefsFromGithubEvent("issue_comment", {
        repository,
        issue: { number: 12 },
      }),
    ).toEqual([]);
  });

  it("returns nothing for a push-to-no-PR suite, a wrong shape or another event", () => {
    expect(
      prRefsFromGithubEvent("check_suite", {
        action: "completed",
        repository,
        check_suite: { pull_requests: [] },
      }),
    ).toEqual([]);
    expect(
      prRefsFromGithubEvent("check_suite", {
        action: "completed",
        check_suite: {},
      }),
    ).toEqual([]);
    expect(prRefsFromGithubEvent("push", { repository })).toEqual([]);
  });
});

describe("POST /webhook pull_request", () => {
  const previous = process.env.GITHUB_WEBHOOK_SECRET;
  beforeEach(() => {
    process.env.GITHUB_WEBHOOK_SECRET = SECRET;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
    else process.env.GITHUB_WEBHOOK_SECRET = previous;
  });

  function routesWith(
    dispatch: (
      delivery: GithubPullRequestDelivery,
      deliveryId: string | undefined,
    ) => Promise<number>,
  ) {
    const deps = {
      taskBoard: () => {
        throw new Error("a pull_request event reads no PR card");
      },
      contextFactory: () => {
        throw new Error("a pull_request event builds no context");
      },
      automationEvents: () =>
        ({
          dispatchGithubPullRequest: dispatch,
        }) as unknown as AutomationEventDispatcher,
    } as GithubWebhookDeps;
    return createGithubWebhookRoutes(deps);
  }

  function post(routes: ReturnType<typeof routesWith>, payload: unknown) {
    const body = JSON.stringify(payload);
    return routes.request("/webhook", {
      method: "POST",
      body,
      headers: {
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": `sha256=${new Bun.CryptoHasher("sha256", SECRET).update(body).digest("hex")}`,
      },
    });
  }

  const repository = {
    id: 4242,
    full_name: "acme/storefront",
    html_url: "https://github.com/acme/storefront",
  };

  it("hands a merged pull request to the automation dispatcher", async () => {
    const calls: [GithubPullRequestDelivery, string | undefined][] = [];
    const routes = routesWith(async (delivery, deliveryId) => {
      calls.push([delivery, deliveryId]);
      return 2;
    });
    const res = await post(routes, {
      action: "closed",
      repository,
      pull_request: { merged: true },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, fired: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toBe("delivery-1");
    expect(calls[0]![0].repo).toBe("acme/storefront");
    expect(calls[0]![0].events.map((e) => e.type)).toEqual([
      "github.pull_request.closed",
      "github.pull_request.merged",
    ]);
  });

  it("ignores an action no starter watches", async () => {
    let called = false;
    const routes = routesWith(async () => {
      called = true;
      return 0;
    });
    const res = await post(routes, { action: "labeled", repository });
    expect(await res.json()).toEqual({ ok: true, ignored: "action" });
    expect(called).toBe(false);
  });

  it("answers 200 when the dispatch fails, so the delivery is not retried", async () => {
    const routes = routesWith(async () => {
      throw new Error("db down");
    });
    const res = await post(routes, { action: "opened", repository });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, fired: 0 });
  });
});
