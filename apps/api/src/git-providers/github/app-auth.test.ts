import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import {
  GITHUB_SCOPED_PERMISSIONS,
  OPTIONAL_MINT_PERMISSIONS,
} from "@decocms/shared/github-repo-scope";
import {
  buildAppJwt,
  GithubAppAuth,
  installationCacheKey,
  type InstallationToken,
  invalidTokenScope,
  mapInstallation,
  MAX_TOKEN_REPOSITORIES,
  nextPermissionSet,
  pruneExpiredTokens,
  usableAppKey,
} from "./app-auth";

/** A throwaway RSA pair. Real crypto, generated per run — nothing is mocked. */
function throwawayKeyPair() {
  return generateKeyPairSync("rsa", { modulusLength: 2048 });
}

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

describe("buildAppJwt", () => {
  const { privateKey, publicKey } = throwawayKeyPair();
  const now = 1_700_000_000;

  test("emits an RS256 JWT with GitHub's claims", () => {
    const pkcs1 = privateKey
      .export({ type: "pkcs1", format: "pem" })
      .toString();
    const jwt = buildAppJwt({
      appId: "12345",
      privateKeyPem: pkcs1,
      nowSeconds: now,
    });
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [header, payload, signature] = parts as [string, string, string];

    expect(decodeSegment(header)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decodeSegment(payload)).toEqual({
      iat: now - 60,
      exp: now + 540,
      iss: "12345",
    });
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
  });

  test("accepts PKCS#8 as well as GitHub's PKCS#1 PEM", () => {
    const pkcs8 = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const jwt = buildAppJwt({
      appId: "1",
      privateKeyPem: pkcs8,
      nowSeconds: now,
    });
    const [header, payload, signature] = jwt.split(".") as [
      string,
      string,
      string,
    ];
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
  });

  test("a different key does not verify", () => {
    const other = throwawayKeyPair();
    const jwt = buildAppJwt({
      appId: "1",
      privateKeyPem: other.privateKey
        .export({ type: "pkcs1", format: "pem" })
        .toString(),
      nowSeconds: now,
    });
    const [header, payload, signature] = jwt.split(".") as [
      string,
      string,
      string,
    ];
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(false);
  });

  test("stays under GitHub's 10-minute cap", () => {
    const jwt = buildAppJwt({
      appId: "1",
      privateKeyPem: privateKey
        .export({ type: "pkcs1", format: "pem" })
        .toString(),
      nowSeconds: now,
    });
    const payload = decodeSegment(jwt.split(".")[1]!) as {
      iat: number;
      exp: number;
    };
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
    expect(payload.iat).toBeLessThan(now);
    expect(payload.exp).toBeGreaterThan(now);
  });
});

describe("nextPermissionSet", () => {
  test("walks the ladder in OPTIONAL_MINT_PERMISSIONS order, then stops", () => {
    const rungs: Record<string, string>[] = [];
    let current: Record<string, string> | null = {
      ...GITHUB_SCOPED_PERMISSIONS,
    };
    while (current) {
      rungs.push(current);
      current = nextPermissionSet(current);
    }
    // Full set, then one rung per optional permission.
    expect(rungs).toHaveLength(OPTIONAL_MINT_PERMISSIONS.length + 1);
    expect(rungs[0]).toEqual(GITHUB_SCOPED_PERMISSIONS);
    for (let i = 0; i < OPTIONAL_MINT_PERMISSIONS.length; i++) {
      const dropped = OPTIONAL_MINT_PERMISSIONS.slice(0, i + 1);
      const rung = rungs[i + 1]!;
      for (const p of dropped) expect(p in rung).toBe(false);
      for (const p of OPTIONAL_MINT_PERMISSIONS.slice(i + 1)) {
        expect(rung[p]).toBe("read");
      }
    }
    const last = rungs[rungs.length - 1]!;
    expect(last).toEqual({
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      issues: "write",
    });
  });

  test("never drops a required permission", () => {
    expect(
      nextPermissionSet({ contents: "write", metadata: "read" }),
    ).toBeNull();
    expect(nextPermissionSet({})).toBeNull();
  });

  test("skips optionals that were not requested", () => {
    // `deployments` absent: the first rung drops `checks` directly.
    expect(nextPermissionSet({ contents: "write", checks: "read" })).toEqual({
      contents: "write",
    });
  });

  test("does not mutate its input", () => {
    const input = { contents: "write", deployments: "read" };
    nextPermissionSet(input);
    expect(input).toEqual({ contents: "write", deployments: "read" });
  });
});

describe("installationCacheKey", () => {
  test("is insensitive to repository/permission order and repo casing", () => {
    const a = installationCacheKey(42, {
      repositories: ["Beta", "alpha"],
      permissions: { contents: "write", metadata: "read" },
    });
    const b = installationCacheKey(42, {
      repositories: ["alpha", "beta"],
      permissions: { metadata: "read", contents: "write" },
    });
    expect(a).toBe(b);
  });

  test("distinguishes installation, repositories and permission levels", () => {
    const base = installationCacheKey(1, {
      repositories: ["a"],
      permissions: { contents: "read" },
    });
    expect(
      installationCacheKey(2, {
        repositories: ["a"],
        permissions: { contents: "read" },
      }),
    ).not.toBe(base);
    expect(
      installationCacheKey(1, {
        repositories: ["b"],
        permissions: { contents: "read" },
      }),
    ).not.toBe(base);
    expect(
      installationCacheKey(1, {
        repositories: ["a"],
        permissions: { contents: "write" },
      }),
    ).not.toBe(base);
    expect(installationCacheKey(1, {})).not.toBe(base);
  });

  test("separates a scope by id from the same numbers spelled as names", () => {
    const byId = installationCacheKey(1, { repositoryIds: [7] });
    expect(byId).not.toBe(installationCacheKey(1, { repositories: ["7"] }));
    expect(byId).not.toBe(installationCacheKey(1, {}));
    expect(installationCacheKey(1, { repositoryIds: [9, 7] })).toBe(
      installationCacheKey(1, { repositoryIds: [7, 9] }),
    );
    expect(installationCacheKey(1, { repositoryIds: [7, 9] })).not.toBe(byId);
  });
});

describe("invalidTokenScope", () => {
  test("accepts an unrestricted scope and either restricted spelling", () => {
    expect(invalidTokenScope({})).toBeNull();
    expect(invalidTokenScope({ repositories: ["alpha"] })).toBeNull();
    expect(invalidTokenScope({ repositoryIds: [1] })).toBeNull();
  });

  test("rejects an empty scope, which GitHub would read as every repo", () => {
    expect(invalidTokenScope({ repositories: [] })).toContain("1 to");
    expect(invalidTokenScope({ repositoryIds: [] })).toContain("1 to");
  });

  test("rejects more repositories than GitHub mints for", () => {
    const ids = Array.from(
      { length: MAX_TOKEN_REPOSITORIES + 1 },
      (_, i) => i + 1,
    );
    expect(invalidTokenScope({ repositoryIds: ids })).toContain("1 to");
    expect(invalidTokenScope({ repositoryIds: ids.slice(1) })).toBeNull();
  });

  test("rejects the two spellings together and non-identifier ids", () => {
    expect(
      invalidTokenScope({ repositories: ["alpha"], repositoryIds: [1] }),
    ).toContain("never both");
    expect(invalidTokenScope({ repositoryIds: [0] })).toContain(
      "positive integer",
    );
    expect(invalidTokenScope({ repositoryIds: [1, 1.5] })).toContain(
      "positive integer",
    );
    expect(invalidTokenScope({ repositoryIds: [Number.MAX_VALUE] })).toContain(
      "positive integer",
    );
  });
});

describe("pruneExpiredTokens", () => {
  function tokenExpiringAt(ms: number): InstallationToken {
    return { token: "t", expiresAt: new Date(ms), permissions: {} };
  }

  test("removes only entries whose expiry is at or before now", () => {
    const cache = new Map<string, InstallationToken>([
      ["expired", tokenExpiringAt(1_000)],
      ["boundary", tokenExpiringAt(2_000)],
      ["live", tokenExpiringAt(3_000)],
    ]);

    pruneExpiredTokens(cache, 2_000);

    expect([...cache.keys()]).toEqual(["live"]);
  });

  test("leaves the cache untouched when nothing has expired", () => {
    const cache = new Map<string, InstallationToken>([
      ["a", tokenExpiringAt(5_000)],
      ["b", tokenExpiringAt(6_000)],
    ]);

    pruneExpiredTokens(cache, 1_000);

    expect(cache.size).toBe(2);
  });
});

describe("mapInstallation", () => {
  test("maps a user or organization installation", () => {
    expect(
      mapInstallation({
        id: 77,
        html_url:
          "https://github.com/organizations/org_example/settings/installations/77",
        account: {
          id: 9001,
          login: "org_example",
          avatar_url: "https://avatars.example/9001",
          type: "Organization",
        },
      }),
    ).toEqual({
      installationId: 77,
      externalAccountId: "9001",
      login: "org_example",
      avatarUrl: "https://avatars.example/9001",
      accountType: "Organization",
      htmlUrl:
        "https://github.com/organizations/org_example/settings/installations/77",
    });
  });

  test("tolerates a missing avatar, type and html_url", () => {
    expect(
      mapInstallation({ id: 1, account: { id: 2, login: "someone" } }),
    ).toEqual({
      installationId: 1,
      externalAccountId: "2",
      login: "someone",
      avatarUrl: null,
      accountType: "User",
      htmlUrl: null,
    });
  });

  test("returns null without a usable account", () => {
    expect(mapInstallation({ id: 1, account: null })).toBeNull();
    expect(mapInstallation({ id: 1 })).toBeNull();
    expect(mapInstallation({ id: 1, account: { login: "x" } })).toBeNull();
    expect(mapInstallation({ account: { id: 2, login: "x" } })).toBeNull();
  });
});

describe("usableAppKey", () => {
  const key = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;
  const config = (privateKeyPem: string) => ({
    appId: "1",
    privateKeyPem,
    clientId: "c",
    clientSecret: "s",
    slug: "studio",
  });

  test("accepts a key that can actually sign", () => {
    expect(usableAppKey(config(key))).toBe(true);
  });

  /**
   * Every one of these is a non-empty string, so the env reader is happy with
   * it. Without this gate they would make the App look configured, take every
   * repository off its legacy connection, and then fail at the first mint.
   */
  test("rejects the ways a PEM arrives mangled from a secret store", () => {
    expect(usableAppKey(config(key.replace(/\n/g, " ")))).toBe(false);
    expect(usableAppKey(config(key.slice(0, 120)))).toBe(false);
    expect(usableAppKey(config("not a key"))).toBe(false);
  });
});

describe("GithubAppAuth.installationToken", () => {
  const privateKeyPem = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;

  /** A GitHub that 422s any mint asking for `statuses` or `deployments`. */
  function fakeGithub(message: string) {
    const requested: Record<string, string>[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          permissions: Record<string, string>;
        };
        requested.push(body.permissions);
        if (
          "statuses" in body.permissions ||
          "deployments" in body.permissions
        ) {
          return Response.json({ message }, { status: 422 });
        }
        return Response.json({
          token: "ghs_test",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: body.permissions,
        });
      },
    });
    return { server, requested };
  }

  for (const message of [
    "The permissions requested are not granted to this installation.",
    "Repository is not in this installation, or the requested permissions exceed what the GitHub App was granted.",
  ]) {
    test(`sheds ungranted optional permissions on "${message}"`, async () => {
      const { server, requested } = fakeGithub(message);
      try {
        const auth = new GithubAppAuth(
          {
            appId: "1",
            privateKeyPem,
            clientId: "c",
            clientSecret: "s",
            slug: "studio",
          },
          { apiBaseUrl: server.url.origin },
        );
        const token = await auth.installationToken(1, {
          permissions: GITHUB_SCOPED_PERMISSIONS,
        });
        expect(token.token).toBe("ghs_test");
        expect(token.permissions).not.toHaveProperty("statuses");
        expect(token.permissions).not.toHaveProperty("deployments");
        expect(token.permissions).toHaveProperty("checks", "read");
        expect(requested).toHaveLength(3);
      } finally {
        server.stop(true);
      }
    });
  }
});

describe("GithubAppAuth.listConnectableInstallations", () => {
  const privateKeyPem = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;

  /** A GitHub that lists three installations to one user token. */
  function fakeGithub() {
    const repositories: Record<
      string,
      { id: number; full_name: string; permissions: { admin: boolean } }[]
    > = {
      "11": [{ id: 1, full_name: "own-org/a", permissions: { admin: true } }],
      "22": [
        { id: 2, full_name: "member-org/b", permissions: { admin: false } },
        { id: 3, full_name: "member-org/c", permissions: { admin: false } },
      ],
      "33": [],
    };
    return Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/user/installations") {
          return Response.json({
            installations: [
              {
                id: 11,
                account: { id: 1, login: "own-org", type: "Organization" },
              },
              {
                id: 22,
                account: { id: 2, login: "member-org", type: "Organization" },
              },
              {
                id: 33,
                account: { id: 3, login: "empty-org", type: "Organization" },
              },
            ],
          });
        }
        const match = /^\/user\/installations\/(\d+)\/repositories$/.exec(
          url.pathname,
        );
        const listed = match ? repositories[match[1]!] : undefined;
        if (!listed) return new Response("not found", { status: 404 });
        return Response.json({
          total_count: listed.length,
          repositories: listed,
        });
      },
    });
  }

  test("returns installations the user administers nothing in as blocked, with the reason", async () => {
    const server = fakeGithub();
    try {
      const auth = new GithubAppAuth(
        {
          appId: "1",
          privateKeyPem,
          clientId: "c",
          clientSecret: "s",
          slug: "studio",
        },
        { apiBaseUrl: server.url.origin },
      );
      const { connectable, blocked } = await auth.listConnectableInstallations(
        "flow",
        "synthetic-user-token",
      );
      expect(connectable.map((item) => item.login)).toEqual(["own-org"]);
      expect(
        blocked.map((item) => ({ login: item.login, reason: item.reason })),
      ).toEqual([
        { login: "member-org", reason: "not_admin" },
        { login: "empty-org", reason: "not_admin" },
      ]);
      // A blocked installation still cannot be connected through the picker.
      const access = await auth.repositoryAccess(
        "flow",
        "synthetic-user-token",
        22,
      );
      expect(access).toEqual({ repositories: [], nonAdminCount: 2 });
    } finally {
      server.stop(true);
    }
  });
});
