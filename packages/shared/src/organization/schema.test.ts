import { describe, expect, it } from "bun:test";
import {
  autoResolveConflictsEnabled,
  DEFAULT_ON_FLAGS,
  ModelSlotSchema,
  orgFlagEnabled,
  orgFlagTurnedOn,
  SubmoduleCredentialSchema,
} from "./schema";

describe("orgFlagTurnedOn", () => {
  const flag = "order_monitor_shopify";

  it("is true only when the flag went from off to on", () => {
    expect(orgFlagTurnedOn(null, { [flag]: true }, flag)).toBe(true);
    expect(orgFlagTurnedOn({}, { [flag]: true }, flag)).toBe(true);
    expect(orgFlagTurnedOn({ [flag]: false }, { [flag]: true }, flag)).toBe(
      true,
    );
  });

  it("is false when it was already on, stays off, or turns off", () => {
    expect(orgFlagTurnedOn({ [flag]: true }, { [flag]: true }, flag)).toBe(
      false,
    );
    expect(orgFlagTurnedOn(null, null, flag)).toBe(false);
    expect(orgFlagTurnedOn({}, { voice_mode: true }, flag)).toBe(false);
    expect(orgFlagTurnedOn({ [flag]: true }, { [flag]: false }, flag)).toBe(
      false,
    );
    // A replace that drops the key leaves it unset, which is off.
    expect(orgFlagTurnedOn({ [flag]: true }, {}, flag)).toBe(false);
  });

  it("counts a default-on flag as on while unset", () => {
    expect(
      orgFlagTurnedOn({}, { reviewer_enabled: true }, "reviewer_enabled"),
    ).toBe(false);
    expect(
      orgFlagTurnedOn({ reviewer_enabled: false }, {}, "reviewer_enabled"),
    ).toBe(true);
  });
});

describe("orgFlagEnabled", () => {
  it("default-on flags read as enabled unless stored exactly false", () => {
    expect(DEFAULT_ON_FLAGS.has("reviewer_enabled")).toBe(true);
    // unset / null / true → on; only explicit false opts out.
    expect(orgFlagEnabled(null, "reviewer_enabled")).toBe(true);
    expect(orgFlagEnabled(undefined, "reviewer_enabled")).toBe(true);
    expect(orgFlagEnabled({}, "reviewer_enabled")).toBe(true);
    expect(orgFlagEnabled({ reviewer_enabled: null }, "reviewer_enabled")).toBe(
      true,
    );
    expect(orgFlagEnabled({ reviewer_enabled: true }, "reviewer_enabled")).toBe(
      true,
    );
    expect(
      orgFlagEnabled({ reviewer_enabled: false }, "reviewer_enabled"),
    ).toBe(false);
  });

  it("home chat org connections are on unless an org turned them off", () => {
    expect(DEFAULT_ON_FLAGS.has("home_chat_org_connections")).toBe(true);
    expect(orgFlagEnabled(null, "home_chat_org_connections")).toBe(true);
    expect(orgFlagEnabled({}, "home_chat_org_connections")).toBe(true);
    expect(
      orgFlagEnabled(
        { home_chat_org_connections: false },
        "home_chat_org_connections",
      ),
    ).toBe(false);
  });

  it("per-person sandbox chat memory is on unless an org turned it off", () => {
    expect(orgFlagEnabled({}, "sandbox_chat_user_memory")).toBe(true);
    expect(
      orgFlagEnabled(
        { sandbox_chat_user_memory: false },
        "sandbox_chat_user_memory",
      ),
    ).toBe(false);
  });

  it("the Blog view is off until an org turns it on", () => {
    expect(DEFAULT_ON_FLAGS.has("blog_view_enabled")).toBe(false);
    expect(orgFlagEnabled({}, "blog_view_enabled")).toBe(false);
    expect(
      orgFlagEnabled({ blog_view_enabled: true }, "blog_view_enabled"),
    ).toBe(true);
  });

  it("default-off flags read as disabled unless stored exactly true", () => {
    expect(DEFAULT_ON_FLAGS.has("auto_merge")).toBe(false);
    expect(orgFlagEnabled(null, "auto_merge")).toBe(false);
    expect(orgFlagEnabled(undefined, "auto_merge")).toBe(false);
    expect(orgFlagEnabled({}, "auto_merge")).toBe(false);
    expect(orgFlagEnabled({ auto_merge: null }, "auto_merge")).toBe(false);
    expect(orgFlagEnabled({ auto_merge: false }, "auto_merge")).toBe(false);
    expect(orgFlagEnabled({ auto_merge: true }, "auto_merge")).toBe(true);
  });

  it("auto_resolve_conflicts inherits auto_merge until set explicitly", () => {
    expect(autoResolveConflictsEnabled(null)).toBe(false);
    expect(autoResolveConflictsEnabled({})).toBe(false);
    expect(autoResolveConflictsEnabled({ auto_merge: true })).toBe(true);
    expect(autoResolveConflictsEnabled({ auto_merge: false })).toBe(false);
    // An explicit value wins in BOTH directions — that is the whole split.
    expect(
      autoResolveConflictsEnabled({
        auto_merge: true,
        auto_resolve_conflicts: false,
      }),
    ).toBe(false);
    expect(
      autoResolveConflictsEnabled({
        auto_merge: false,
        auto_resolve_conflicts: true,
      }),
    ).toBe(true);
    // Raw jsonb bypasses zod: a non-boolean is not "explicit".
    expect(
      autoResolveConflictsEnabled({
        auto_merge: true,
        auto_resolve_conflicts: "false",
      }),
    ).toBe(true);
  });

  it("a non-boolean stored value follows the branch's strict comparison", () => {
    // Reads hit raw jsonb, bypassing zod: only a strict boolean flips the gate.
    expect(
      orgFlagEnabled({ reviewer_enabled: "true" }, "reviewer_enabled"),
    ).toBe(true);
    expect(orgFlagEnabled({ auto_merge: "true" }, "auto_merge")).toBe(false);
  });
});

describe("ModelSlotSchema", () => {
  it("accepts a normal model slot", () => {
    expect(
      ModelSlotSchema.safeParse({
        keyId: "key_1",
        modelId: "claude-sonnet-5",
        title: "Sonnet 5",
      }).success,
    ).toBe(true);
  });

  it("rejects an oversized keyId, modelId, or title", () => {
    // Regression: #6961 capped every sibling free-text field but left these three unbounded.
    const longString = "x".repeat(501);
    expect(
      ModelSlotSchema.safeParse({ keyId: longString, modelId: "m" }).success,
    ).toBe(false);
    expect(
      ModelSlotSchema.safeParse({ keyId: "k", modelId: longString }).success,
    ).toBe(false);
    expect(
      ModelSlotSchema.safeParse({
        keyId: "k",
        modelId: "m",
        title: longString,
      }).success,
    ).toBe(false);
  });
});

describe("SubmoduleCredentialSchema", () => {
  it("accepts a normal host/secretId pair", () => {
    expect(
      SubmoduleCredentialSchema.safeParse({
        host: "github.com",
        secretId: "sec_1",
      }).success,
    ).toBe(true);
  });

  it("lowercases the host so it matches the daemon's exact-string comparison", () => {
    const result = SubmoduleCredentialSchema.safeParse({
      host: "GitHub.COM",
      secretId: "sec_1",
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data.host).toBe("github.com");
  });

  it("rejects an oversized host or secretId", () => {
    // Regression: these two were left unbounded, unlike every sibling settings string field.
    const longString = "x".repeat(501);
    expect(
      SubmoduleCredentialSchema.safeParse({
        host: longString.replace(/x/g, "a"),
        secretId: "sec_1",
      }).success,
    ).toBe(false);
    expect(
      SubmoduleCredentialSchema.safeParse({
        host: "github.com",
        secretId: longString,
      }).success,
    ).toBe(false);
  });
});
