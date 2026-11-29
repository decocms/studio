import { describe, expect, test } from "bun:test";
import {
  BLOCKED_PROVIDER_BASE_URL,
  createGuardedProviderFetch,
  guardProviderBaseUrl,
} from "./base-url-guard";

const resolvesTo =
  (...addresses: string[]) =>
  async () =>
    addresses;

describe("guardProviderBaseUrl", () => {
  test("blocks a hostname whose DNS points at the metadata endpoint", async () => {
    expect(
      await guardProviderBaseUrl("https://models.attacker.example/v1", {
        localMode: false,
        resolveHost: resolvesTo("169.254.169.254"),
      }),
    ).toBe(BLOCKED_PROVIDER_BASE_URL);
  });

  test("blocks a hostname that fails to resolve", async () => {
    expect(
      await guardProviderBaseUrl("https://models.attacker.example/v1", {
        localMode: false,
        resolveHost: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).toBe(BLOCKED_PROVIDER_BASE_URL);
  });

  test("allows a hostname that resolves to a public address", async () => {
    expect(
      await guardProviderBaseUrl("https://api.example.com/v1", {
        localMode: false,
        resolveHost: resolvesTo("93.184.215.14"),
      }),
    ).toBeNull();
  });

  test("local mode allows loopback model servers but still requires http(s)", async () => {
    expect(
      await guardProviderBaseUrl("http://localhost:11434/v1", {
        localMode: true,
      }),
    ).toBeNull();
    expect(
      await guardProviderBaseUrl("file:///etc/passwd", { localMode: true }),
    ).toBe(BLOCKED_PROVIDER_BASE_URL);
  });

  test("the e2e opt-in admits only localhost/127.0.0.1 with an explicit port", async () => {
    const opts = { localMode: false, allowLocalBaseUrl: true } as const;
    expect(
      await guardProviderBaseUrl("http://127.0.0.1:4010/v1", opts),
    ).toBeNull();
    expect(
      await guardProviderBaseUrl("http://localhost:4010/v1", opts),
    ).toBeNull();
    for (const url of [
      "http://169.254.169.254/latest/meta-data",
      "http://10.0.0.5:8080/v1",
      "http://[::1]:4010/v1",
      "http://127.0.0.1/v1",
      "file:///etc/passwd",
    ]) {
      expect(await guardProviderBaseUrl(url, opts)).toBe(
        BLOCKED_PROVIDER_BASE_URL,
      );
    }
  });

  test("defaults to the deployment setting, which is not local mode under test", async () => {
    expect(await guardProviderBaseUrl("http://127.0.0.1:11434/v1")).toBe(
      BLOCKED_PROVIDER_BASE_URL,
    );
  });
});

describe("createGuardedProviderFetch", () => {
  test("refuses a private URL without calling fetch", async () => {
    let calls = 0;
    const guarded = createGuardedProviderFetch(
      { localMode: false },
      async () => {
        calls++;
        return new Response("{}");
      },
    );

    await expect(
      guarded("http://169.254.169.254/v1/chat/completions"),
    ).rejects.toThrow(BLOCKED_PROVIDER_BASE_URL);
    expect(calls).toBe(0);
  });

  test("refuses to follow a redirect from a public URL", async () => {
    const guarded = createGuardedProviderFetch(
      { localMode: false },
      async (_url, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 307,
          headers: { Location: "http://127.0.0.1/" },
        });
      },
    );

    await expect(
      guarded("https://203.0.113.10/v1/chat/completions", { method: "POST" }),
    ).rejects.toThrow("Refusing to follow a redirect");
  });

  test("passes a public request through", async () => {
    const guarded = createGuardedProviderFetch(
      { localMode: false },
      async () => new Response("ok", { status: 200 }),
    );

    const res = await guarded("https://203.0.113.10/v1/models");
    expect(await res.text()).toBe("ok");
  });
});
