import { afterEach, describe, expect, mock, test } from "bun:test";
import { GitProviderError } from "../types";
import { gitlabFetch, gitlabJson } from "./http";

describe("gitlabJson", () => {
  test("parses a well-formed 2xx body", async () => {
    const res = new Response(JSON.stringify({ id: 1 }), { status: 200 });
    await expect(gitlabJson(res, "get_repo")).resolves.toEqual({ id: 1 });
  });

  test("degrades a malformed 2xx body into a GitProviderError instead of a raw SyntaxError", async () => {
    const res = new Response("<html>Not JSON</html>", { status: 200 });
    await expect(gitlabJson(res, "get_repo")).rejects.toBeInstanceOf(
      GitProviderError,
    );
  });
});

describe("gitlabFetch host guard", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("does not call a self-managed host on a private address", async () => {
    const fetch = mock(async () => new Response("{}", { status: 200 }));
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;

    await expect(
      gitlabFetch("https://169.254.169.254/api/v4/user", "tok"),
    ).rejects.toBeInstanceOf(GitProviderError);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("does not follow a redirect to a private address", async () => {
    const fetch = mock(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://10.0.0.5/" },
        }),
    );
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;

    // A public IP literal: vetted without a DNS lookup.
    await expect(
      gitlabFetch("https://203.0.113.10/api/v4/user", "tok"),
    ).rejects.toBeInstanceOf(GitProviderError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
