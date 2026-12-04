import { describe, expect, it } from "bun:test";
import { callerMayReachProject, isCardInVisibleProject } from "./project-scope";
import type { StudioContext } from "./studio-context";
import { getDecopilotId } from "@decocms/shared/sdk";

const hidden = new Set(["vir_hidden"]);
const card = (overrides: {
  virtualMcpId?: string | null;
  repo?: string | null;
  threads?: { virtualMcpId: string | null }[];
}) => ({ virtualMcpId: null, repo: null, threads: [], ...overrides });

describe("isCardInVisibleProject", () => {
  it("shows every card when nothing is hidden", () => {
    expect(
      isCardInVisibleProject(new Set(), card({ virtualMcpId: "vir_hidden" })),
    ).toBe(true);
  });

  it("shows unfiled cards and cards in visible projects", () => {
    expect(isCardInVisibleProject(hidden, card({}))).toBe(true);
    expect(
      isCardInVisibleProject(
        hidden,
        card({ virtualMcpId: "vir_open", repo: "acme/site" }),
      ),
    ).toBe(true);
  });

  it("hides a card stamped for a hidden project", () => {
    expect(
      isCardInVisibleProject(hidden, card({ virtualMcpId: "vir_hidden" })),
    ).toBe(false);
  });

  it("hides a card whose repo holds a hidden project's id", () => {
    expect(isCardInVisibleProject(hidden, card({ repo: " vir_hidden " }))).toBe(
      false,
    );
  });

  it("hides a card with a thread under a hidden project", () => {
    expect(
      isCardInVisibleProject(
        hidden,
        card({
          virtualMcpId: "vir_open",
          threads: [{ virtualMcpId: null }, { virtualMcpId: "vir_hidden" }],
        }),
      ),
    ).toBe(false);
  });
});

describe("callerMayReachProject", () => {
  const ctx = (role: string, projects?: string[]) =>
    ({
      auth: {
        user: { id: "u", role },
        ...(projects
          ? { permissions: { projects }, permissionsOrganizationId: "org" }
          : {}),
      },
      organization: { id: "org", role },
      access: { getRole: () => role },
    }) as unknown as StudioContext;

  it("admits every project for an unscoped or admin caller", async () => {
    expect(await callerMayReachProject(ctx("owner"), "p2")).toBe(true);
    expect(await callerMayReachProject(ctx("admin", ["p1"]), "p2")).toBe(true);
  });

  it("admits only the projects a scoped role lists", async () => {
    expect(await callerMayReachProject(ctx("editor", ["p1"]), "p1")).toBe(true);
    expect(await callerMayReachProject(ctx("editor", ["p1"]), "p2")).toBe(
      false,
    );
    expect(await callerMayReachProject(ctx("editor", []), "p1")).toBe(false);
  });

  it("admits Decopilot whatever the role's project list", async () => {
    const decopilot = getDecopilotId("org");
    expect(await callerMayReachProject(ctx("editor", ["p1"]), decopilot)).toBe(
      true,
    );
    expect(await callerMayReachProject(ctx("editor", []), decopilot)).toBe(
      true,
    );
  });
});
