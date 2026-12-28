import { describe, expect, test } from "bun:test";
import { APP_TOKEN_HEADER } from "@/mcp-clients/url-security";
import { getWellKnownEditorConnection } from "@decocms/shared/sdk";
import type { StudioContext } from "@/core/studio-context";
import {
  buildAuthorizationHeaderValue,
  allowlistedAppFor,
  appTokenCacheKey,
  connectionAppToken,
  isChatRunContext,
  isEditorConnectionFor,
  receivesAppToken,
  sanitizeCustomHeaders,
  serializeRunMetadataHeader,
  stripBindingMetadata,
} from "./headers";

describe("buildAuthorizationHeaderValue", () => {
  test("defaults to Bearer for a plain token", () => {
    expect(buildAuthorizationHeaderValue("abc123")).toBe("Bearer abc123");
  });

  test("sends a full scheme verbatim when the token already has one", () => {
    expect(buildAuthorizationHeaderValue("Token token=abc123")).toBe(
      "Token token=abc123",
    );
  });

  test("trims surrounding whitespace", () => {
    expect(buildAuthorizationHeaderValue("  abc123  ")).toBe("Bearer abc123");
  });
});

describe("stripBindingMetadata", () => {
  test("strips __binding from a top-level object value", () => {
    const input = {
      connection: {
        __type: "@deco/database",
        value: "conn_1",
        __binding: [{ name: "QUERY" }],
      },
    };
    expect(stripBindingMetadata(input)).toEqual({
      connection: { __type: "@deco/database", value: "conn_1" },
    });
  });

  test("strips __binding from array items", () => {
    const input = {
      connections: [
        {
          __type: "@deco/database",
          value: "conn_1",
          __binding: [{ name: "QUERY" }],
        },
        {
          __type: "@deco/database",
          value: "conn_2",
          __binding: [{ name: "QUERY" }],
        },
      ],
    };
    expect(stripBindingMetadata(input)).toEqual({
      connections: [
        { __type: "@deco/database", value: "conn_1" },
        { __type: "@deco/database", value: "conn_2" },
      ],
    });
  });

  test("strips __binding nested inside a grouped object", () => {
    const input = {
      group: {
        connection: {
          __type: "@deco/llm",
          value: "conn_3",
          __binding: [{ name: "CHAT" }],
        },
      },
    };
    expect(stripBindingMetadata(input)).toEqual({
      group: {
        connection: { __type: "@deco/llm", value: "conn_3" },
      },
    });
  });

  test("leaves values without __binding unchanged", () => {
    const input = { foo: "bar", nested: { baz: 1 } };
    expect(stripBindingMetadata(input)).toEqual(input);
  });

  test("passes through non-object values", () => {
    expect(stripBindingMetadata(null)).toBeNull();
    expect(stripBindingMetadata(undefined)).toBeUndefined();
    expect(stripBindingMetadata("x")).toBe("x");
  });
});

describe("serializeRunMetadataHeader", () => {
  test("returns null for undefined or empty metadata", () => {
    expect(serializeRunMetadataHeader(undefined)).toBeNull();
    expect(serializeRunMetadataHeader({})).toBeNull();
  });

  test("serializes small metadata to JSON", () => {
    expect(serializeRunMetadataHeader({ taskBoardItemId: "abc" })).toBe(
      JSON.stringify({ taskBoardItemId: "abc" }),
    );
  });

  test("drops metadata that would exceed the header size cap", () => {
    const oversized = { note: "x".repeat(9 * 1024) };
    expect(serializeRunMetadataHeader(oversized)).toBeNull();
  });

  test("drops metadata whose byte size exceeds the cap despite a smaller UTF-16 length", () => {
    // 3000 4-byte emoji: ~12KB in bytes, under 8K in UTF-16 code units.
    const oversized = { note: "\u{1F600}".repeat(3000) };
    expect(serializeRunMetadataHeader(oversized)).toBeNull();
  });

  test("drops metadata outside the HTTP header ByteString range", () => {
    const nonLatin1 = { title: "日本語のタイトル" };
    expect(serializeRunMetadataHeader(nonLatin1)).toBeNull();
  });

  test("keeps metadata whose characters are all within the Latin-1 byte range", () => {
    const latin1 = { note: "café" };
    expect(serializeRunMetadataHeader(latin1)).toBe(JSON.stringify(latin1));
  });
});

describe("sanitizeCustomHeaders CR/LF guard", () => {
  test("drops a header value containing a raw CRLF", () => {
    expect(
      sanitizeCustomHeaders({
        "X-Api-Key": "abc123",
        "X-Injected": "value\r\nX-Evil: 1",
      }),
    ).toEqual({ "X-Api-Key": "abc123" });
  });

  test("drops a header value containing a lone LF or CR", () => {
    expect(
      sanitizeCustomHeaders({
        "X-Lf": "value\ninjected",
        "X-Cr": "value\rinjected",
      }),
    ).toEqual({});
  });

  test("drops a header whose key contains an injected CRLF", () => {
    expect(
      sanitizeCustomHeaders({
        "X-Api-Key": "abc123",
        "X-Injected\r\nX-Evil: 1": "value",
      }),
    ).toEqual({ "X-Api-Key": "abc123" });
  });
});

describe("sanitizeCustomHeaders reserved-name guard", () => {
  test("drops a custom header that would override the Authorization header", () => {
    expect(
      sanitizeCustomHeaders({
        "X-Api-Key": "abc123",
        Authorization: "Bearer spoofed",
      }),
    ).toEqual({ "X-Api-Key": "abc123" });
  });

  test("drops a reserved name regardless of case", () => {
    expect(
      sanitizeCustomHeaders({
        "x-caller-id": "spoofed-connection",
        "X-Studio-Token": "spoofed-token",
      }),
    ).toEqual({});
  });
});

describe("sanitizeCustomHeaders", () => {
  test("returns an empty object for undefined headers", () => {
    expect(sanitizeCustomHeaders(undefined)).toEqual({});
  });

  test("keeps safe, small header values unchanged", () => {
    expect(sanitizeCustomHeaders({ "X-Api-Key": "abc123" })).toEqual({
      "X-Api-Key": "abc123",
    });
  });

  test("drops a header value outside the HTTP header ByteString range", () => {
    expect(
      sanitizeCustomHeaders({
        "X-Api-Key": "abc123",
        "X-Title": "日本語のタイトル",
      }),
    ).toEqual({ "X-Api-Key": "abc123" });
  });

  test("drops a header value exceeding the size cap", () => {
    expect(
      sanitizeCustomHeaders({
        "X-Api-Key": "abc123",
        "X-Oversized": "x".repeat(9 * 1024),
      }),
    ).toEqual({ "X-Api-Key": "abc123" });
  });
});

describe("editor app token", () => {
  test("a custom header cannot set it", () => {
    expect(
      sanitizeCustomHeaders({
        [APP_TOKEN_HEADER]: "forged",
        "X-Deco-App-Token": "x",
      }),
    ).toEqual({});
  });

  const ORIGINS = ["https://editor.decocms.com"];
  const builtIn = getWellKnownEditorConnection(
    "org_1",
    "https://editor.decocms.com",
  );

  test("only the built-in editor connection of the request's org, at the allowlisted origin", () => {
    expect(isEditorConnectionFor(builtIn, "org_1", ORIGINS)).toBe(true);
    // Another org's editor connection, or the request acting in another org.
    expect(isEditorConnectionFor(builtIn, "org_2", ORIGINS)).toBe(false);
    expect(isEditorConnectionFor(builtIn, undefined, ORIGINS)).toBe(false);
    // A copy keeps the brand (spread), a stored row or JSON never has it.
    expect(isEditorConnectionFor({ ...builtIn }, "org_1", ORIGINS)).toBe(true);
    expect(
      isEditorConnectionFor(
        JSON.parse(JSON.stringify(builtIn)),
        "org_1",
        ORIGINS,
      ),
    ).toBe(false);
    expect(
      isEditorConnectionFor(
        {
          id: "editor_org_1",
          organization_id: "org_1",
          connection_url: "https://editor.decocms.com/mcp",
        },
        "org_1",
        ORIGINS,
      ),
    ).toBe(false);
    // id and organization disagree.
    expect(
      isEditorConnectionFor(
        { ...builtIn, organization_id: "org_2" },
        "org_2",
        ORIGINS,
      ),
    ).toBe(false);
    // Pointed elsewhere, or the allowlist changed.
    expect(
      isEditorConnectionFor(
        { ...builtIn, connection_url: "https://evil.test/mcp" },
        "org_1",
        ORIGINS,
      ),
    ).toBe(false);
    expect(
      isEditorConnectionFor(builtIn, "org_1", ["https://other.decocms.com"]),
    ).toBe(false);
    expect(isEditorConnectionFor(builtIn, "org_1", [])).toBe(false);
    // Not an editor id at all.
    expect(
      isEditorConnectionFor({ ...builtIn, id: "conn_123" }, "org_1", ORIGINS),
    ).toBe(false);
  });

  test("a stored connection with the editor's id gets none", async () => {
    const ctx = {
      auth: { user: { id: "u1" }, method: "session" },
      organization: { id: "org_1" },
    } as unknown as StudioContext;
    expect(
      await connectionAppToken(
        {
          id: "editor_org_1",
          organization_id: "org_1",
          connection_url: "https://editor.decocms.com/mcp",
        },
        ctx,
      ),
    ).toBeNull();
  });

  test("a Studio JWT caller gets none (the editor then refuses its CMS)", async () => {
    const ctx = {
      auth: { user: { id: "u1" }, method: "studioJwt" },
      organization: { id: "org_1" },
    } as unknown as StudioContext;
    expect(await connectionAppToken(builtIn, ctx)).toBeNull();
  });

  test("the proxy's token cache never shares a token between credentials or orgs", () => {
    const c = (auth: Record<string, unknown>, scopes?: string[]) =>
      ({
        auth: { user: { id: "u1" }, ...auth },
        boundAuth: { oauthToolScopes: scopes ? new Set(scopes) : undefined },
      }) as unknown as StudioContext;
    const keys = [
      appTokenCacheKey(c({ method: "session" }), "editor", "org_1"),
      appTokenCacheKey(c({ method: "session" }), "editor", "org_2"),
      appTokenCacheKey(
        c({ method: "mcpOAuth", oauthClientId: "a" }),
        "editor",
        "org_1",
      ),
      appTokenCacheKey(
        c({ method: "mcpOAuth", oauthClientId: "b" }),
        "editor",
        "org_1",
      ),
      appTokenCacheKey(
        c({ method: "mcpOAuth", oauthClientId: "a" }, ["CMS_READ"]),
        "editor",
        "org_1",
      ),
      appTokenCacheKey(
        c({ method: "apiKey", apiKey: { id: "k1" } }),
        "editor",
        "org_1",
      ),
      appTokenCacheKey(
        c({ method: "apiKey", apiKey: { id: "k2" } }),
        "editor",
        "org_1",
      ),
      appTokenCacheKey(
        c({ method: "session", user: { id: "u2" } }),
        "editor",
        "org_1",
      ),
      // Same credential and org, another app.
      appTokenCacheKey(c({ method: "session" }), "plp", "org_1"),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(appTokenCacheKey(c({}), "editor", "org_1")).toBeNull();
  });
});

describe("receivesAppToken", () => {
  const EDITOR_ORIGINS = ["https://editor.decocms.com"];
  const APP_ORIGINS = { plp: ["https://plp.decocms.com"] };
  const editorConn = getWellKnownEditorConnection(
    "org_1",
    "https://editor.decocms.com",
  );

  test("true for the built-in editor connection", () => {
    expect(
      receivesAppToken(editorConn, "org_1", EDITOR_ORIGINS, APP_ORIGINS),
    ).toBe(true);
  });

  test("true for a PLP-allowlisted connection", () => {
    expect(
      receivesAppToken(
        {
          id: "conn_x",
          organization_id: "org_1",
          connection_url: "https://plp.decocms.com/farm/mcp",
        },
        "org_1",
        EDITOR_ORIGINS,
        APP_ORIGINS,
      ),
    ).toBe(true);
  });

  test("false for an ordinary connection", () => {
    expect(
      receivesAppToken(
        {
          id: "conn_y",
          organization_id: "org_1",
          connection_url: "https://other.test/mcp",
        },
        "org_1",
        EDITOR_ORIGINS,
        APP_ORIGINS,
      ),
    ).toBe(false);
  });

  test("false when no origins are allowlisted", () => {
    expect(
      receivesAppToken(
        {
          id: "conn_y",
          organization_id: "org_1",
          connection_url: "https://plp.decocms.com/mcp",
        },
        "org_1",
        [],
        {},
      ),
    ).toBe(false);
  });
});

describe("allowlisted app connections", () => {
  const PLP = { plp: ["https://plp.decocms.com"] };
  const conn = (url: string | null, org = "org_1") => ({
    organization_id: org,
    connection_url: url,
  });

  test("a connection of the request's org at an allowlisted origin gets that app", () => {
    expect(
      allowlistedAppFor(conn("https://plp.decocms.com/farm/mcp"), "org_1", PLP)
        ?.audience,
    ).toBe("deco:plp");
  });

  test("anything else gets none", () => {
    // Another org's connection, or no org on the request.
    expect(
      allowlistedAppFor(
        conn("https://plp.decocms.com/mcp", "org_2"),
        "org_1",
        PLP,
      ),
    ).toBeNull();
    expect(
      allowlistedAppFor(conn("https://plp.decocms.com/mcp"), undefined, PLP),
    ).toBeNull();
    // Another origin, a look-alike host, credentials in the URL, plain http, no URL.
    for (const url of [
      "https://evil.test/mcp",
      "https://plp.decocms.com.evil.test/mcp",
      "https://user:pw@plp.decocms.com/mcp",
      "http://plp.decocms.com/mcp",
      "not a url",
      null,
    ]) {
      expect(allowlistedAppFor(conn(url), "org_1", PLP)).toBeNull();
    }
    // Nothing allowlisted, an http origin that is not localhost, an unknown app.
    expect(
      allowlistedAppFor(conn("https://plp.decocms.com/mcp"), "org_1", {}),
    ).toBeNull();
    expect(
      allowlistedAppFor(conn("http://plp.decocms.com/mcp"), "org_1", {
        plp: ["http://plp.decocms.com"],
      }),
    ).toBeNull();
    expect(
      allowlistedAppFor(conn("https://x.decocms.com/mcp"), "org_1", {
        nope: ["https://x.decocms.com"],
      }),
    ).toBeNull();
  });

  test("each app gets its own manifest from its own origin", () => {
    const both = {
      ...PLP,
      "product-match": ["https://product-match.decocms.com"],
    };
    const pm = allowlistedAppFor(
      conn("https://product-match.decocms.com/api/mcp"),
      "org_1",
      both,
    );
    expect(pm?.id).toBe("product-match");
    expect(pm?.audience).toBe("deco:product-match");
    expect(pm?.permissions.map((p) => p.id)).toEqual([
      "product-match:read",
      "product-match:operate",
    ]);
    expect(
      allowlistedAppFor(conn("https://plp.decocms.com/mcp"), "org_1", both)?.id,
    ).toBe("plp");
  });

  test("http is allowed for localhost dev", () => {
    expect(
      allowlistedAppFor(conn("http://localhost:8787/mcp"), "org_1", {
        plp: ["http://localhost:8787"],
      })?.id,
    ).toBe("plp");
  });
});

describe("isChatRunContext", () => {
  const ctx = (
    auth: Record<string, unknown>,
    metadata: Record<string, unknown>,
  ) => ({ auth, metadata }) as unknown as StudioContext;

  test("a sandbox run's key and an in-process run are chat runs (no editor app token)", () => {
    expect(isChatRunContext(ctx({ boundThreadId: "thrd_1" }, {}))).toBe(true);
    expect(
      isChatRunContext(ctx({ method: "session" }, { threadId: "thrd_1" })),
    ).toBe(true);
  });

  test("the person's browser session is not", () => {
    expect(
      isChatRunContext(ctx({ method: "session", user: { id: "u1" } }, {})),
    ).toBe(false);
  });
});
