import { afterAll, describe, expect, it } from "bun:test";
import {
  APP_TOKEN_HEADER,
  createGuardedRedirectFetch,
  createNoRedirectFetch,
  guardAgainstPrivateUrl,
  isPrivateUrl,
  resolvesToPrivateAddress,
  withTimeout,
} from "./url-security";

describe("isPrivateUrl", () => {
  it("blocks plain private/loopback/link-local IPv4", () => {
    expect(isPrivateUrl("http://127.0.0.1/")).toBe(true);
    expect(isPrivateUrl("http://10.0.0.5/")).toBe(true);
    expect(isPrivateUrl("http://169.254.169.254/")).toBe(true);
  });

  it("blocks RFC 6598 CGNAT shared address space (100.64.0.0/10)", () => {
    // Alibaba Cloud's internal metadata endpoint lives in this range.
    expect(isPrivateUrl("http://100.100.100.200/")).toBe(true);
    expect(isPrivateUrl("http://100.64.0.1/")).toBe(true);
    expect(isPrivateUrl("http://100.127.255.255/")).toBe(true);
    // Outside the /10: 100.63.x.x and 100.128.x.x are ordinary public space.
    expect(isPrivateUrl("http://100.63.255.255/")).toBe(false);
    expect(isPrivateUrl("http://100.128.0.0/")).toBe(false);
  });

  it("blocks a 6to4-embedded CGNAT IPv4 address", () => {
    // 2002:6464:6464:: embeds 100.100.100.100 (within 100.64.0.0/10)
    expect(isPrivateUrl("http://[2002:6464:6464::]/")).toBe(true);
  });

  it("blocks a 6to4-embedded private IPv4 address", () => {
    // 2002:7f00:1:: embeds 127.0.0.1 (6to4: 2002:WWXX:YYZZ::)
    expect(isPrivateUrl("http://[2002:7f00:1::]/")).toBe(true);
    // 2002:a9fe:a9fe:: embeds 169.254.169.254 (cloud metadata endpoint)
    expect(isPrivateUrl("http://[2002:a9fe:a9fe::]/")).toBe(true);
  });

  it("blocks a NAT64-embedded private IPv4 address", () => {
    // 64:ff9b::/96 well-known prefix + embedded IPv4 in the last 32 bits
    expect(isPrivateUrl("http://[64:ff9b::127.0.0.1]/")).toBe(true);
    expect(isPrivateUrl("http://[64:ff9b::169.254.169.254]/")).toBe(true);
  });

  it("blocks a private IPv4 embedded via deprecated IPv4-compatible IPv6 (::a.b.c.d)", () => {
    // `new URL()` normalizes ::127.0.0.1 to ::7f00:1 before isPrivateUrl sees
    // it — the old dotted-quad regex never matched, silently letting these
    // through despite looking like an active guard.
    expect(isPrivateUrl("http://[::127.0.0.1]/")).toBe(true);
    expect(isPrivateUrl("http://[::10.0.0.5]/")).toBe(true);
    expect(isPrivateUrl("http://[::192.168.1.1]/")).toBe(true);
    expect(isPrivateUrl("http://[::100.100.100.200]/")).toBe(true);
  });

  it("does not block a public IPv4 embedded via 6to4/NAT64", () => {
    // 2002:0808:0808:: embeds 8.8.8.8
    expect(isPrivateUrl("http://[2002:808:808::]/")).toBe(false);
    expect(isPrivateUrl("http://[64:ff9b::8.8.8.8]/")).toBe(false);
  });

  it("does not block ordinary public URLs", () => {
    expect(isPrivateUrl("https://example.com/mcp")).toBe(false);
    expect(isPrivateUrl("http://8.8.8.8/")).toBe(false);
    expect(isPrivateUrl("http://[::8.8.8.8]/")).toBe(false);
  });

  it("blocks non-http(s) schemes that would otherwise slip past the host check", () => {
    // file:/data: carry no host, so the private-IP checks never fire for them.
    expect(isPrivateUrl("file:///etc/passwd")).toBe(true);
    expect(isPrivateUrl("file:///flag")).toBe(true);
    expect(isPrivateUrl("data:text/plain,hi")).toBe(true);
    expect(isPrivateUrl("gopher://example.com/")).toBe(true);
    expect(isPrivateUrl("ftp://example.com/x")).toBe(true);
  });

  it("still allows http and https", () => {
    expect(isPrivateUrl("http://example.com/")).toBe(false);
    expect(isPrivateUrl("https://example.com/mcp")).toBe(false);
  });

  it("blocks fully-qualified names with a trailing dot", () => {
    expect(isPrivateUrl("http://localhost./")).toBe(true);
    expect(isPrivateUrl("http://metadata.google.internal./")).toBe(true);
    expect(isPrivateUrl("http://printer.local./")).toBe(true);
    expect(isPrivateUrl("https://example.com./")).toBe(false);
  });
});

describe("guardAgainstPrivateUrl", () => {
  it("blocks a public-looking hostname that resolves to a private address", async () => {
    const resolveHost = async () => ["169.254.169.254"];
    expect(
      await guardAgainstPrivateUrl("https://rebind.example/", resolveHost),
    ).toMatch(/private networks/i);
  });

  it("allows a hostname that resolves only to public addresses", async () => {
    const resolveHost = async () => ["93.184.216.34"];
    expect(
      await guardAgainstPrivateUrl("https://public.example/", resolveHost),
    ).toBeNull();
  });

  it("fails closed when the hostname cannot be resolved", async () => {
    const resolveHost = async () => {
      throw new Error("ENOTFOUND");
    };
    expect(
      await guardAgainstPrivateUrl("https://nowhere.example/", resolveHost),
    ).toMatch(/private networks/i);
  });
});

describe("resolvesToPrivateAddress", () => {
  it("blocks a domain whose DNS record points at a private/metadata address", async () => {
    // e.g. an attacker-controlled domain with an A record for the cloud
    // metadata endpoint — isPrivateUrl never sees a literal IP to catch this.
    const resolveHost = async () => ["169.254.169.254"];
    expect(await resolvesToPrivateAddress("evil.com", resolveHost)).toBe(true);
  });

  it("allows a domain that resolves only to public addresses", async () => {
    const resolveHost = async () => ["93.184.216.34"];
    expect(await resolvesToPrivateAddress("example.com", resolveHost)).toBe(
      false,
    );
  });

  it("blocks if any resolved address (v4 or v6) is private, even alongside public ones", async () => {
    const resolveHost = async () => ["8.8.8.8", "10.0.0.5"];
    expect(await resolvesToPrivateAddress("mixed.example", resolveHost)).toBe(
      true,
    );
    const resolveHostV6 = async () => ["2001:db8::1", "::1"];
    expect(
      await resolvesToPrivateAddress("mixed-v6.example", resolveHostV6),
    ).toBe(true);
  });

  it("fails closed when resolution throws or returns nothing", async () => {
    const throwing = async () => {
      throw new Error("NXDOMAIN");
    };
    expect(await resolvesToPrivateAddress("nowhere.example", throwing)).toBe(
      true,
    );

    const empty = async () => [];
    expect(await resolvesToPrivateAddress("empty.example", empty)).toBe(true);
  });
});

describe("withTimeout", () => {
  it("clears its timer once the wrapped promise wins, instead of firing an unhandled rejection later", async () => {
    let rejection: unknown;
    const onUnhandledRejection = (reason: unknown) => {
      rejection = reason;
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      await withTimeout(Promise.resolve("fast"), 10, "should not fire");
      // Give the (leaked, if the bug regresses) timer a chance to fire.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejection).toBeUndefined();
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("still rejects with the timeout message when the wrapped promise is too slow", async () => {
    const never = new Promise<never>(() => {});
    await expect(withTimeout(never, 10, "too slow")).rejects.toThrow(
      "too slow",
    );
  });
});

describe("createNoRedirectFetch", () => {
  it("rejects a 3xx redirect instead of letting the caller follow it", async () => {
    const redirecting = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/" },
      });
    const wrapped = createNoRedirectFetch(redirecting);

    await expect(wrapped("http://example.com/mcp")).rejects.toThrow(
      "Refusing to follow a redirect",
    );
  });

  it("passes through a non-redirect response and forces manual redirect handling", async () => {
    let seenInit: RequestInit | undefined;
    const ok = async (_url: string | URL, init?: RequestInit) => {
      seenInit = init;
      return new Response("{}", { status: 200 });
    };
    const wrapped = createNoRedirectFetch(ok);

    const res = await wrapped("http://example.com/mcp", { method: "POST" });
    expect(res.status).toBe(200);
    expect(seenInit?.redirect).toBe("manual");
  });
});

describe("createGuardedRedirectFetch", () => {
  const seen: {
    path: string;
    method: string;
    body: string;
    auth: string;
    app: string;
  }[] = [];
  const record = async (req: Request) => {
    const { pathname } = new URL(req.url);
    seen.push({
      path: pathname,
      method: req.method,
      body: await req.text(),
      auth: req.headers.get("authorization") ?? "",
      app: req.headers.get(APP_TOKEN_HEADER) ?? "",
    });
    return pathname;
  };
  const other = Bun.serve({
    port: 0,
    fetch: async (req) => new Response(await record(req)),
  });
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = await record(req);
      if (path === "/mcp") return Response.redirect("/mcp/", 307);
      if (path === "/metadata-307")
        return Response.redirect("http://169.254.169.254/latest/", 307);
      if (path === "/metadata-302")
        return Response.redirect("http://169.254.169.254/latest/", 302);
      if (path === "/elsewhere")
        return Response.redirect(`${other.url.origin}/landed`, 307);
      return new Response(`ok ${path}`);
    },
  });
  afterAll(() => {
    server.stop(true);
    other.stop(true);
  });
  const post = { method: "POST", body: '{"id":1}' };
  const auth = { authorization: "Bearer secret" };

  it("follows a 307 the guard allows and resends the method, body and credentials", async () => {
    seen.length = 0;
    const allowSameOrigin = async (url: string) =>
      new URL(url).origin === server.url.origin
        ? null
        : guardAgainstPrivateUrl(url);
    const res = await createGuardedRedirectFetch(allowSameOrigin)(
      `${server.url.origin}/mcp`,
      { ...post, headers: auth },
    );
    expect(await res.text()).toBe("ok /mcp/");
    expect(seen[1]).toEqual({
      path: "/mcp/",
      method: "POST",
      body: '{"id":1}',
      auth: "Bearer secret",
      app: "",
    });
  });

  it("refuses to leave http(s), whatever the guard allows", async () => {
    const wrapped = createGuardedRedirectFetch(
      async () => null,
      async () =>
        new Response(null, {
          status: 307,
          headers: { location: "file:///dev/null" },
        }),
    );
    await expect(wrapped("https://example.com/token", post)).rejects.toThrow(
      "Refusing to follow a redirect",
    );
  });

  it("refuses a 307 or 302 that hops to a cloud-metadata address", async () => {
    const wrapped = createGuardedRedirectFetch(guardAgainstPrivateUrl);
    for (const path of ["/metadata-307", "/metadata-302"]) {
      await expect(
        wrapped(`${server.url.origin}${path}`, post),
      ).rejects.toThrow(
        "Refusing to follow a redirect: URLs targeting private networks are not allowed",
      );
    }
  });

  it("drops Authorization and the app token on a hop to another origin the guard allows", async () => {
    seen.length = 0;
    const res = await createGuardedRedirectFetch(async () => null)(
      `${server.url.origin}/elsewhere`,
      { ...post, headers: { ...auth, [APP_TOKEN_HEADER]: "app.jwt" } },
    );
    expect(await res.text()).toBe("/landed");
    expect(seen[0]?.app).toBe("app.jwt");
    expect(seen[1]?.auth).toBe("");
    expect(seen[1]?.app).toBe("");
    expect(seen[1]?.body).toBe('{"id":1}');
  });
});
