import "../../../test/setup"; // happy-dom: localStorage and location
import { afterEach, describe, expect, test } from "bun:test";
import { completeMcpOAuthRedirect, handleOAuthCallback } from "./mcp-oauth";

const KEY = "mcp:oauth:redirect:";

/** A flow as redirect mode leaves it before going to the provider. */
function storeFlow(state: string, overrides: Record<string, unknown> = {}) {
  localStorage.setItem(
    `${KEY}${state}`,
    JSON.stringify({
      serverUrl: `${window.location.origin}/api/org_example/mcp/conn_1`,
      redirectUrl: `${window.location.origin}/oauth/callback`,
      returnTo: "/connect-app/org_example/conn_1",
      codeVerifier: "verifier",
      clientInfo: { client_id: "client" },
      createdAt: Date.now(),
      ...overrides,
    }),
  );
}

function arriveAtCallback(query: string) {
  window.history.replaceState(null, "", `/oauth/callback?${query}`);
}

afterEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("redirect-mode OAuth callback", () => {
  test("sends the page back to where the flow started, with its state", async () => {
    storeFlow("state-1");
    arriveAtCallback("code=abc&state=state-1");

    expect(await handleOAuthCallback()).toEqual({
      success: true,
      error: undefined,
      returnTo: "/connect-app/org_example/conn_1?oauth_state=state-1",
    });
    expect(
      JSON.parse(localStorage.getItem(`${KEY}state-1`) ?? "{}"),
    ).toMatchObject({ callback: { code: "abc" } });
  });

  test("brings a provider's refusal back to the page, which reports it once", async () => {
    storeFlow("state-2");
    arriveAtCallback(
      "error=access_denied&error_description=Denied&state=state-2",
    );

    const result = await handleOAuthCallback();
    expect(result.success).toBe(false);
    expect(result.returnTo).toBe(
      "/connect-app/org_example/conn_1?oauth_state=state-2",
    );

    const params = {
      state: "state-2",
      connectionId: "conn_1",
      orgSlug: "org_example",
    };
    expect((await completeMcpOAuthRedirect(params)).error).toBe("Denied");
    expect((await completeMcpOAuthRedirect(params)).error).toBe(
      "OAuth sign-in expired. Try again.",
    );
  });

  test("a code left for one connection is not exchanged for another", async () => {
    storeFlow("state-3", { callback: { code: "abc" } });

    const result = await completeMcpOAuthRedirect({
      state: "state-3",
      connectionId: "conn_2",
      orgSlug: "org_example",
    });
    expect(result.error).toBe("OAuth sign-in expired. Try again.");
    expect(localStorage.getItem(`${KEY}state-3`)).toBeNull();
  });

  test("keeps iss from the callback and rejects a code from another issuer", async () => {
    storeFlow("state-6", {
      expectedIssuer: { issuer: "https://auth.example.com", required: false },
    });
    arriveAtCallback("code=abc&state=state-6&iss=https%3A%2F%2Fhonest.example");
    await handleOAuthCallback();
    expect(
      JSON.parse(localStorage.getItem(`${KEY}state-6`) ?? "{}"),
    ).toMatchObject({
      callback: { code: "abc", iss: "https://honest.example" },
    });

    const result = await completeMcpOAuthRedirect({
      state: "state-6",
      connectionId: "conn_1",
      orgSlug: "org_example",
    });
    expect(result.error).toBe(
      "OAuth response came from an unexpected authorization server",
    );
  });

  test("ignores a flow that would leave the origin or is too old", async () => {
    storeFlow("state-4", { returnTo: "//evil.example/steal" });
    arriveAtCallback("code=abc&state=state-4");
    expect((await handleOAuthCallback()).returnTo).toBeUndefined();

    storeFlow("state-5", { createdAt: Date.now() - 11 * 60_000 });
    arriveAtCallback("code=abc&state=state-5");
    expect((await handleOAuthCallback()).returnTo).toBeUndefined();
  });
});
