import { describe, expect, it } from "bun:test";
// Load the tool registry first: trigger-add reaches it through its imports,
// and importing the tool on its own hits that cycle mid-initialization.
import "@/tools";
import type { StudioContext } from "@/core/studio-context";
import type { CreateTriggerInput } from "@/storage/automations";
import { AUTOMATION_TRIGGER_ADD } from "./trigger-add";

const ORG = "org_1";

function contextWith(
  repositories: Record<string, { path: string; externalId?: string | null }>,
) {
  const added: CreateTriggerInput[] = [];
  const ctx = {
    auth: { user: { id: "user_1" } },
    organization: { id: ORG, slug: "org-1" },
    access: { check: async () => {} },
    storage: {
      automations: {
        findById: async (id: string) => ({
          id,
          organization_id: ORG,
          name: "On PRs",
          system_key: null,
        }),
        addTrigger: async (input: CreateTriggerInput) => {
          added.push(input);
          return {
            id: "trg_1",
            automation_id: input.automation_id,
            type: input.type,
            cron_expression: null,
            connection_id: null,
            event_type: input.event_type ?? null,
            params: input.params ?? null,
            created_at: "2026-01-01T00:00:00.000Z",
          };
        },
      },
      repositories: {
        findByRef: async (_org: string, ref: { path: string }) => {
          const repo = repositories[ref.path.toLowerCase()];
          return repo
            ? { provider: "github", externalId: "4242", ...repo }
            : null;
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, added };
}

describe("AUTOMATION_TRIGGER_ADD github_pull_request", () => {
  it("stores the event and the repository in its own spelling", async () => {
    const { ctx, added } = contextWith({
      "acme/storefront": { path: "Acme/Storefront" },
    });
    await AUTOMATION_TRIGGER_ADD.handler(
      {
        automation_id: "auto_1",
        type: "github_pull_request",
        event_type: "github.pull_request.merged",
        params: { repo: "acme/storefront", other: "dropped" },
      },
      ctx,
    );
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      type: "github_pull_request",
      connection_id: null,
      event_type: "github.pull_request.merged",
      params: '{"repo":"Acme/Storefront"}',
    });
  });

  it("refuses a repository the org does not have", async () => {
    const { ctx, added } = contextWith({});
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "github_pull_request",
          event_type: "github.pull_request.opened",
          params: { repo: "acme/storefront" },
        },
        ctx,
      ),
    ).rejects.toThrow(/not one of this organization's GitHub repositories/);
    expect(added).toHaveLength(0);
  });

  it("refuses a repository linked by URL only", async () => {
    const { ctx, added } = contextWith({
      "acme/storefront": { path: "acme/storefront", externalId: null },
    });
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "github_pull_request",
          event_type: "github.pull_request.opened",
          params: { repo: "acme/storefront" },
        },
        ctx,
      ),
    ).rejects.toThrow(/linked by URL only/);
    expect(added).toHaveLength(0);
  });

  it("refuses an event it does not deliver, or no repository", async () => {
    const { ctx, added } = contextWith({
      "acme/storefront": { path: "acme/storefront" },
    });
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "github_pull_request",
          event_type: "github.issues.opened",
          params: { repo: "acme/storefront" },
        },
        ctx,
      ),
    ).rejects.toThrow(/event_type must be one of/);
    await expect(
      AUTOMATION_TRIGGER_ADD.handler(
        {
          automation_id: "auto_1",
          type: "github_pull_request",
          event_type: "github.pull_request.opened",
        },
        ctx,
      ),
    ).rejects.toThrow(/params.repo/);
    expect(added).toHaveLength(0);
  });
});
