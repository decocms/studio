import { describe, expect, test } from "bun:test";
import {
  harnessKeepsRunAccess,
  runAccessFor,
  runScopeInputOf,
} from "./run-access";

describe("runAccessFor", () => {
  const organization = {
    id: "org_example",
    slug: "example-org",
    name: "Example Org",
  };
  const host = { ...organization, fs: "write" as const };

  // The run class each trigger stamps on `runMetadata`. A channel message
  // reaches a run as a chat by the org's bot member, or as a card opened for
  // the conversation, which runs like any board card.
  test.each([
    ["chat", undefined],
    ["channel chat", undefined],
    ["board task", "new_task"],
    ["channel card", "new_task"],
    ["automation", "new_task"],
    ["reviewer", "reviewer"],
    ["retry", "retry"],
  ])(
    "a %s run gets its host org alone, with no conversation scope",
    (_trigger, runClass) => {
      const access = runAccessFor({
        organization,
        runClass,
        threadId: "thrd_example",
        includeSameLabel: false,
      });
      expect(access).toEqual({ host, orgs: [host] });
      expect(access.orgs[0]).toBe(access.host);
      expect(access).not.toHaveProperty("conversations");
    },
  );

  test("takes only the org's identity off the context", () => {
    const access = runAccessFor({
      organization: { ...organization, role: "owner" } as typeof organization,
      runClass: undefined,
      threadId: "thrd_example",
      includeSameLabel: false,
    });
    expect(access.host).toEqual(host);
  });

  test("an org without a slug stays without one", () => {
    const access = runAccessFor({
      organization: { id: "org_example" },
      runClass: undefined,
      threadId: "thrd_example",
      includeSameLabel: false,
    });
    expect(access.host.id).toBe("org_example");
    expect(access.host.slug).toBeUndefined();
  });

  describe("from a channel conversation", () => {
    const conv1 = { connectionId: "conn_a", conversationId: "conv_1@g.us" };
    const conv2 = { connectionId: "conn_a", conversationId: "conv_2@g.us" };
    const from = (
      origins: Parameters<typeof runAccessFor>[0]["origins"],
      extra: {
        includeSameLabel?: boolean;
        originLabelValueIds?: string[];
      } = {},
    ) =>
      runAccessFor({
        organization,
        runClass: "new_task",
        threadId: "thrd_example",
        origins,
        includeSameLabel: false,
        ...extra,
      });

    // A card's nearest conversation, a chat's stored origin: one each.
    test("one conversation scopes the run to it, with send", () => {
      expect(from([conv1])).toEqual({
        host,
        orgs: [host],
        conversations: { conversations: ["conn_a:conv_1@g.us"], canSend: true },
      });
    });

    test("a thread origin and a card of the same conversation agree", () => {
      expect(from([conv1, { ...conv1 }, conv1]).conversations).toEqual({
        conversations: ["conn_a:conv_1@g.us"],
        canSend: true,
      });
    });

    test("no conversation leaves the run unscoped", () => {
      expect(from([])).toEqual({ host, orgs: [host] });
      expect(from(undefined)).not.toHaveProperty("conversations");
    });

    test.each([
      ["two conversations", [conv1, conv2]],
      ["one that can't be read", [null]],
      ["a readable one beside an unreadable one", [conv1, null]],
      [
        "a connection id holding ':'",
        [{ connectionId: "conn:a", conversationId: "conv_1@g.us" }],
      ],
      [
        "an empty conversation id",
        [{ connectionId: "conn_a", conversationId: "" }],
      ],
    ])("%s read no channel data", (_case, origins) => {
      expect(from(origins).conversations).toEqual({
        conversations: [],
        canSend: false,
      });
    });

    test("the origin's labels come along only when asked for", () => {
      const labels = { originLabelValueIds: ["lv_1", "lv_2"] };
      expect(from([conv1], labels).conversations).toEqual({
        conversations: ["conn_a:conv_1@g.us"],
        canSend: true,
      });
      expect(
        from([conv1], { ...labels, includeSameLabel: true }).conversations,
      ).toEqual({
        conversations: ["conn_a:conv_1@g.us"],
        labelValueIds: ["lv_1", "lv_2"],
        canSend: true,
      });
      expect(
        from([conv1], { includeSameLabel: true }).conversations?.labelValueIds,
      ).toEqual([]);
    });

    test("a conflicting path gets no labels either", () => {
      expect(
        from([conv1, conv2], {
          includeSameLabel: true,
          originLabelValueIds: ["lv_1"],
        }).conversations,
      ).toEqual({ conversations: [], canSend: false });
    });
  });
});

describe("runScopeInputOf", () => {
  const host = { id: "org_example", fs: "write" as const };

  test("an unscoped run's key carries no scope", () => {
    expect(runScopeInputOf({ host, orgs: [host] })).toBeUndefined();
  });

  test("splits each conversation at its first ':'", () => {
    expect(
      runScopeInputOf({
        host,
        orgs: [host],
        conversations: {
          conversations: ["conn_a:conv:with:colons"],
          labelValueIds: ["lv_1"],
          canSend: true,
        },
      }),
    ).toEqual({
      conversations: [
        { connectionId: "conn_a", conversationId: "conv:with:colons" },
      ],
      labelValueIds: ["lv_1"],
      canSend: true,
    });
  });

  test("an empty scope stays empty, never absent", () => {
    expect(
      runScopeInputOf({
        host,
        orgs: [host],
        conversations: { conversations: [], canSend: false },
      }),
    ).toEqual({ conversations: [], canSend: false });
  });
});

describe("harnessKeepsRunAccess", () => {
  const host = { id: "org_example", fs: "write" as const };
  const unscoped = { host, orgs: [host] };
  const scoped = {
    host,
    orgs: [host],
    conversations: { conversations: ["conn_a:conv_1"], canSend: true },
  };
  const empty = {
    host,
    orgs: [host],
    conversations: { conversations: [], canSend: false },
  };

  test("a run without a scope starts on any harness", () => {
    expect(harnessKeepsRunAccess(unscoped, true)).toBe(true);
    expect(harnessKeepsRunAccess(unscoped, false)).toBe(true);
  });

  test("a scoped run starts only in the sandbox, an empty scope included", () => {
    expect(harnessKeepsRunAccess(scoped, true)).toBe(true);
    expect(harnessKeepsRunAccess(scoped, false)).toBe(false);
    expect(harnessKeepsRunAccess(empty, true)).toBe(true);
    expect(harnessKeepsRunAccess(empty, false)).toBe(false);
  });
});
