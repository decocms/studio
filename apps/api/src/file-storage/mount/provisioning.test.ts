import { describe, expect, it } from "bun:test";
import { homeDisplayName } from "@decocms/shared/organization/home-mount";
import { threadIdFromApiKey } from "../../core/context-factory";
import { runScopeFromApiKey } from "../../core/run-scope";
import {
  buildOrgFsConfig,
  ORG_FS_KEY_TTL_MS,
  orgFsKeyMetadata,
  orgFsSandboxPath,
} from "./provisioning";

describe("buildOrgFsConfig", () => {
  it("returns home (fixed home mount) + outputs + uploads with the given identity", () => {
    const c = buildOrgFsConfig({
      baseUrl: "https://cluster.example",
      orgSlug: "acme",
      token: "tok_abc",
    });
    expect(c.orgSlug).toBe("acme");
    expect(c.token).toBe("tok_abc");
    expect(c.mounts).toEqual([
      { volume: "home", path: "home" },
      { volume: "outputs", path: ".outputs" },
      { volume: "uploads", path: ".uploads" },
    ]);
  });

  it("strips trailing slashes from baseUrl", () => {
    expect(
      buildOrgFsConfig({ baseUrl: "http://x/", orgSlug: "o", token: "t" })
        .baseUrl,
    ).toBe("http://x");
  });
});

describe("orgFsKeyMetadata", () => {
  const org = { id: "org_example", slug: "example" };

  it("is the organization alone for a run with no conversation scope, as today", () => {
    expect(orgFsKeyMetadata(org, undefined)).toEqual({ organization: org });
  });

  it("carries a scoped run's conversations and thread, signed, for the fs routes to narrow by", () => {
    const now = Date.now();
    const metadata = orgFsKeyMetadata(
      org,
      {
        conversations: [{ connectionId: "conn_a", conversationId: "conv_1" }],
        threadId: "thrd_1",
      },
      now,
    );
    expect(metadata.organization).toEqual(org);
    expect(runScopeFromApiKey(metadata, org.id, now)).toEqual({
      kind: "run",
      conversations: [{ connectionId: "conn_a", conversationId: "conv_1" }],
      labelValueIds: [],
      canSend: false,
    });
    expect(threadIdFromApiKey(metadata, org.id, now)).toBe("thrd_1");
    // Bound to the org and to the key's lifetime.
    expect(
      runScopeFromApiKey(metadata, "org_other", now)?.conversations,
    ).toEqual([]);
    expect(threadIdFromApiKey(metadata, "org_other", now)).toBeUndefined();
    expect(
      runScopeFromApiKey(metadata, org.id, now + ORG_FS_KEY_TTL_MS)
        ?.conversations,
    ).toEqual([]);
  });
});

describe("orgFsSandboxPath", () => {
  it("maps each volume to its absolute mount under /app/org", () => {
    expect(orgFsSandboxPath("home", "decks/a.html")).toBe(
      "/app/org/home/decks/a.html",
    );
    expect(orgFsSandboxPath("outputs", "t1/x.png")).toBe(
      "/app/org/.outputs/t1/x.png",
    );
    expect(orgFsSandboxPath("uploads", "t1/a.pdf")).toBe(
      "/app/org/.uploads/t1/a.pdf",
    );
    expect(orgFsSandboxPath("public-core", "slides")).toBe(
      "/app/org/public/core/slides",
    );
    expect(orgFsSandboxPath("my-repo", "skills/x")).toBe(
      "/app/org/my-repo/skills/x",
    );
  });

  it("returns the mount root for an empty path", () => {
    expect(orgFsSandboxPath("home", "")).toBe("/app/org/home");
  });
});

describe("homeDisplayName", () => {
  it("uses the org slug as the Library label", () => {
    expect(homeDisplayName("acme")).toBe("acme");
    expect(homeDisplayName("my-org.2")).toBe("my-org.2");
  });

  it("falls back to 'home' for reserved or unsafe slugs", () => {
    for (const bad of ["output", "upload", "public", "home"]) {
      expect(homeDisplayName(bad)).toBe("home");
    }
    for (const bad of [".hidden", "a/b", "", "..", "with space"]) {
      expect(homeDisplayName(bad)).toBe("home");
    }
  });
});
