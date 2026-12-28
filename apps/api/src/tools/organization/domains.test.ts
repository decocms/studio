import { describe, expect, it, mock } from "bun:test";
import { ORGANIZATION_DOMAIN_ADD, ORGANIZATION_DOMAIN_UPDATE } from "./domains";

function makeCtx(claimedCount: number) {
  const claimed = Array.from({ length: claimedCount }, (_, i) => ({
    id: `domain-${i}`,
  }));

  return {
    auth: { user: { id: "user-1", email: "dev@example.com" } },
    organization: { id: "org-a" },
    access: { check: mock(async () => {}) },
    storage: {
      organizationDomains: {
        getByOrgAndDomain: mock(async () => null),
        listByOrganizationId: mock(async () => claimed),
        add: mock(async (organizationId: string, domain: string) => ({
          id: "new-domain",
          organizationId,
          domain,
          joinMode: "off",
          verificationStatus: "pending",
          verificationMethod: null,
          verificationToken: "tok",
          verifiedAt: null,
        })),
      },
    },
  } as unknown as Parameters<typeof ORGANIZATION_DOMAIN_ADD.handler>[1];
}

describe("ORGANIZATION_DOMAIN_ADD", () => {
  it("rejects a new domain once the org is at the cap", async () => {
    const ctx = makeCtx(50);

    await expect(
      ORGANIZATION_DOMAIN_ADD.handler({ domain: "acme.com" }, ctx),
    ).rejects.toThrow(/at most 50 domains/i);

    expect(
      (
        ctx as unknown as {
          storage: { organizationDomains: { add: ReturnType<typeof mock> } };
        }
      ).storage.organizationDomains.add,
    ).not.toHaveBeenCalled();
  });

  it("allows a new domain below the cap", async () => {
    const ctx = makeCtx(49);

    const result = await ORGANIZATION_DOMAIN_ADD.handler(
      { domain: "acme.com" },
      ctx,
    );

    expect(result.domain).toBe("acme.com");
  });
});

describe("public and disposable domains", () => {
  it("refuses an email-verified claim on a disposable domain", async () => {
    const ctx = makeCtx(0);
    (ctx as unknown as { auth: { user: Record<string, unknown> } }).auth.user =
      {
        id: "user-1",
        email: "dev@yopmail.com",
        emailVerified: true,
      };

    await expect(
      ORGANIZATION_DOMAIN_ADD.handler(
        { domain: "yopmail.com", joinMode: "request" },
        ctx,
      ),
    ).rejects.toThrow(/generic email domain/i);
  });

  function makeUpdateCtx(domain: string) {
    return {
      auth: { user: { id: "user-1", email: `dev@${domain}` } },
      organization: { id: "org-a" },
      access: { check: mock(async () => {}) },
      storage: {
        organizationDomains: {
          getById: mock(async () => ({
            id: "d-1",
            organizationId: "org-a",
            domain,
            joinMode: "off",
            verificationStatus: "verified",
            verificationMethod: "email",
            verificationToken: null,
            verifiedAt: null,
          })),
          updateJoinMode: mock(async (id: string, joinMode: string) => ({
            id,
            organizationId: "org-a",
            domain,
            joinMode,
            verificationStatus: "verified",
            verificationMethod: "email",
            verificationToken: null,
            verifiedAt: null,
          })),
        },
      },
    } as unknown as Parameters<typeof ORGANIZATION_DOMAIN_UPDATE.handler>[1];
  }

  it("refuses turning on join requests for an existing regional public domain claim", async () => {
    await expect(
      ORGANIZATION_DOMAIN_UPDATE.handler(
        { id: "d-1", joinMode: "request" },
        makeUpdateCtx("uol.com.br"),
      ),
    ).rejects.toThrow(/public or disposable/i);
  });

  it("still allows turning join off for such a claim, and requests for a corporate one", async () => {
    const off = await ORGANIZATION_DOMAIN_UPDATE.handler(
      { id: "d-1", joinMode: "off" },
      makeUpdateCtx("uol.com.br"),
    );
    expect(off.joinMode).toBe("off");

    const request = await ORGANIZATION_DOMAIN_UPDATE.handler(
      { id: "d-1", joinMode: "request" },
      makeUpdateCtx("acme.com"),
    );
    expect(request.joinMode).toBe("request");
  });
});
