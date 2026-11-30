import { describe, expect, it } from "bun:test";
import {
  githubPullRequestDelivery,
  triggerWatchesRepo,
} from "./github-pull-request";

const repository = {
  id: 4242,
  full_name: "acme/storefront",
  html_url: "https://github.com/acme/storefront",
};

describe("githubPullRequestDelivery", () => {
  it("maps an action to its github.pull_request event, with the MCP's payload shape", () => {
    const payload = {
      action: "opened",
      repository,
      pull_request: { number: 7, merged: false },
      sender: { login: "octocat" },
    };
    expect(githubPullRequestDelivery(payload)).toEqual({
      repo: "acme/storefront",
      host: "github.com",
      repoId: "4242",
      events: [
        {
          type: "github.pull_request.opened",
          data: {
            event: "github.pull_request.opened",
            subject: "acme/storefront",
            sender: "octocat",
            repo: "acme/storefront",
            repository: "acme/storefront",
            action: "opened",
            payload,
          },
        },
      ],
    });
  });

  it("reads synchronize, reopened and ready_for_review", () => {
    for (const action of ["synchronize", "reopened", "ready_for_review"]) {
      expect(
        githubPullRequestDelivery({ action, repository })?.events.map(
          (e): string => e.type,
        ),
      ).toEqual([`github.pull_request.${action}`]);
    }
  });

  it("answers both closed and merged for a merged pull request", () => {
    const merged = githubPullRequestDelivery({
      action: "closed",
      repository,
      pull_request: { merged: true },
    });
    expect(merged?.events.map((e) => e.type)).toEqual([
      "github.pull_request.closed",
      "github.pull_request.merged",
    ]);
    expect(merged?.events.map((e) => e.data.event)).toEqual([
      "github.pull_request.closed",
      "github.pull_request.merged",
    ]);
  });

  it("answers only closed for a pull request closed without merging", () => {
    expect(
      githubPullRequestDelivery({
        action: "closed",
        repository,
        pull_request: { merged: false },
      })?.events.map((e) => e.type),
    ).toEqual(["github.pull_request.closed"]);
  });

  it("ignores actions no starter watches, and a fake merged action", () => {
    for (const action of ["labeled", "edited", "review_requested", "merged"]) {
      expect(githubPullRequestDelivery({ action, repository })).toBeNull();
    }
  });

  it("ignores a payload without a repository or action", () => {
    expect(githubPullRequestDelivery({ action: "opened" })).toBeNull();
    expect(
      githubPullRequestDelivery({
        action: "opened",
        repository: { full_name: "no-slash" },
      }),
    ).toBeNull();
    expect(githubPullRequestDelivery({ repository })).toBeNull();
    // No repository id: nothing a verified link could match.
    expect(
      githubPullRequestDelivery({
        action: "opened",
        repository: { full_name: "acme/storefront" },
      }),
    ).toBeNull();
    expect(githubPullRequestDelivery(null)).toBeNull();
  });

  it("takes the host from the repository url", () => {
    expect(
      githubPullRequestDelivery({
        action: "opened",
        repository: {
          id: 1,
          full_name: "acme/storefront",
          html_url: "https://GHE.example.com/acme/storefront",
        },
      })?.host,
    ).toBe("ghe.example.com");
    expect(
      githubPullRequestDelivery({
        action: "opened",
        repository: { id: 1, full_name: "acme/storefront" },
      })?.host,
    ).toBe("github.com");
  });
});

describe("triggerWatchesRepo", () => {
  it("matches the repo param case-insensitively", () => {
    expect(
      triggerWatchesRepo('{"repo":"Acme/Storefront"}', "acme/storefront"),
    ).toBe(true);
    expect(triggerWatchesRepo('{"repo":"acme/other"}', "acme/storefront")).toBe(
      false,
    );
  });

  it("matches nothing without a readable repo param", () => {
    expect(triggerWatchesRepo(null, "acme/storefront")).toBe(false);
    expect(triggerWatchesRepo("{}", "acme/storefront")).toBe(false);
    expect(triggerWatchesRepo("not json", "acme/storefront")).toBe(false);
  });
});
