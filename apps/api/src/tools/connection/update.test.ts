import { describe, expect, mock, test } from "bun:test";
import {
  COLLECTION_CONNECTIONS_UPDATE,
  resolveFinalConnectionUrl,
  stripImmutableUpdateFields,
} from "./update";

describe("stripImmutableUpdateFields", () => {
  test("drops organization_id so a connection can't be reassigned to another org", () => {
    const sanitized = stripImmutableUpdateFields({
      title: "New title",
      organization_id: "org_attacker",
    });

    expect(sanitized).toEqual({ title: "New title" });
  });

  test("drops id, created_by, and created_at alongside organization_id", () => {
    const sanitized = stripImmutableUpdateFields({
      id: "conn_forged",
      organization_id: "org_attacker",
      created_by: "user_forged",
      created_at: "1970-01-01T00:00:00.000Z",
      title: "Still allowed",
    });

    expect(sanitized).toEqual({ title: "Still allowed" });
  });

  test("leaves mutable fields untouched", () => {
    const sanitized = stripImmutableUpdateFields({
      title: "New title",
      description: "New description",
    });

    expect(sanitized).toEqual({
      title: "New title",
      description: "New description",
    });
  });
});

describe("resolveFinalConnectionUrl", () => {
  test("keeps the existing URL when connection_url is omitted", () => {
    expect(
      resolveFinalConnectionUrl({ title: "New title" }, "https://old.invalid"),
    ).toBe("https://old.invalid");
  });

  test("clears the URL when the caller explicitly sends null", () => {
    expect(
      resolveFinalConnectionUrl(
        { connection_type: "STDIO", connection_url: null },
        "https://old.invalid",
      ),
    ).toBeNull();
  });

  test("applies a new URL when provided", () => {
    expect(
      resolveFinalConnectionUrl(
        { connection_url: "https://new.invalid" },
        "https://old.invalid",
      ),
    ).toBe("https://new.invalid");
  });
});

describe("COLLECTION_CONNECTIONS_UPDATE project metadata", () => {
  const stored = {
    siteSlug: "my-site",
    sandboxMap: { user_1: { main: { id: "vm_1" } } },
    decoAnalytics: { id: "s_own", key: "dq_own" },
  };

  function makeCtx() {
    const row = {
      id: "vir_1",
      organization_id: "org_1",
      title: "Project",
      connection_type: "VIRTUAL",
      connection_url: "virtual://vir_1",
      metadata: stored,
      configuration_state: null,
      configuration_scopes: null,
      configuration_secret_fields: null,
    };
    const update = mock(async (_id: string, data: Record<string, unknown>) => ({
      ...row,
      ...data,
    }));
    const ctx = {
      auth: { user: { id: "user_1" } },
      organization: { id: "org_1", slug: "org" },
      access: { check: mock(async () => {}) },
      storage: {
        connections: { findById: mock(async () => row), update },
        virtualMcps: {
          findById: mock(async () => ({
            ...row,
            metadata: stored,
          })),
        },
      },
    } as unknown as Parameters<typeof COLLECTION_CONNECTIONS_UPDATE.handler>[1];
    return { ctx, update };
  }

  test("a client write can neither set nor drop server-managed keys", async () => {
    const { ctx, update } = makeCtx();

    await COLLECTION_CONNECTIONS_UPDATE.handler(
      {
        id: "vir_1",
        data: {
          metadata: {
            siteSlug: "my-site",
            note: "hello",
            decoAnalytics: { id: "s_other_tenant", key: "dq_x" },
            sandboxMap: {},
          },
        },
      },
      ctx,
    );

    const written = update.mock.calls[0]?.[1].metadata as Record<
      string,
      unknown
    >;
    expect(written.note).toBe("hello");
    expect(written.decoAnalytics).toEqual(stored.decoAnalytics);
    expect(written.sandboxMap).toEqual(stored.sandboxMap);
  });

  test("clearing the metadata keeps the server-managed keys", async () => {
    const { ctx, update } = makeCtx();

    await COLLECTION_CONNECTIONS_UPDATE.handler(
      { id: "vir_1", data: { metadata: null } },
      ctx,
    );

    const written = update.mock.calls[0]?.[1].metadata as Record<
      string,
      unknown
    >;
    expect(written.decoAnalytics).toEqual(stored.decoAnalytics);
  });
});
