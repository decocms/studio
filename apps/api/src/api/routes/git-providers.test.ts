import { describe, expect, test } from "bun:test";
import { sanitizeReturnTo, setupNotice, withGitNotice } from "./git-providers";

describe("sanitizeReturnTo", () => {
  test("keeps a same-origin path", () => {
    expect(sanitizeReturnTo("/acme/settings/repositories")).toBe(
      "/acme/settings/repositories",
    );
    expect(sanitizeReturnTo("/acme?tab=git#top")).toBe("/acme?tab=git#top");
  });

  test("falls back to the root when absent", () => {
    expect(sanitizeReturnTo(undefined)).toBe("/");
    expect(sanitizeReturnTo(null)).toBe("/");
    expect(sanitizeReturnTo("")).toBe("/");
  });

  /**
   * The provider redirect echoes this value back, so anything that could
   * resolve to another origin is an open redirect and must be refused.
   */
  test("refuses anything that can leave the origin", () => {
    expect(sanitizeReturnTo("https://evil.example/steal")).toBe("/");
    expect(sanitizeReturnTo("//evil.example/steal")).toBe("/");
    expect(sanitizeReturnTo("/\\evil.example")).toBe("/");
    expect(sanitizeReturnTo("\\\\evil.example")).toBe("/");
    expect(sanitizeReturnTo("javascript:alert(1)")).toBe("/");
    expect(sanitizeReturnTo("acme/settings")).toBe("/");
    for (const control of ["\r", "\n", "\t"]) {
      expect(sanitizeReturnTo(`/${control}/evil.example/steal`)).toBe("/");
    }
  });
});

describe("setupNotice", () => {
  test("an install waiting for an owner's approval is a request notice", () => {
    expect(setupNotice("request")).toBe("requested");
  });

  test("a finished install or update, or no action, carries no notice", () => {
    expect(setupNotice("install")).toBeNull();
    expect(setupNotice("update")).toBeNull();
    expect(setupNotice(undefined)).toBeNull();
    expect(setupNotice("")).toBeNull();
    expect(setupNotice("REQUEST")).toBeNull();
  });
});

describe("withGitNotice", () => {
  test("adds the notice and keeps the destination's own query and hash", () => {
    expect(
      withGitNotice(
        "/acme/settings/repositories?git_flow=f&git_return=true#top",
        "requested",
      ),
    ).toBe(
      "/acme/settings/repositories?git_flow=f&git_return=true&git_notice=requested#top",
    );
    expect(withGitNotice("/", "requested")).toBe("/?git_notice=requested");
  });

  test("replaces a previous notice, and no notice clears it", () => {
    expect(withGitNotice("/a?git_notice=other", "requested")).toBe(
      "/a?git_notice=requested",
    );
    expect(withGitNotice("/a?git_notice=requested&x=1", null)).toBe("/a?x=1");
  });

  test("never produces a destination that leaves the origin", () => {
    expect(withGitNotice("/.//evil.example", "requested")).toBe("/");
  });
});
