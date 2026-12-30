import { describe, expect, it } from "bun:test";
import {
  TASK_BOARD_ITEM_DELETED_EVENT,
  TASK_BOARD_ITEM_PRS_UPDATED_EVENT,
  TASK_BOARD_ITEM_UPDATED_EVENT,
} from "@decocms/shared/task-board";
import {
  boardEventForListener,
  callerMayReachProject,
  isCardHidden,
  isCardInVisibleProject,
  isCommentHidden,
} from "./project-scope";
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

describe("callerMayReachProject", () => {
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

describe("isCardHidden and isCommentHidden", () => {
  it("load nothing for a role that hides nothing", async () => {
    // A load would throw: these callers have no storage.
    for (const caller of [ctx("owner"), ctx("editor", ["*"])]) {
      expect(
        await isCardHidden(
          { ...caller, storage: {} } as StudioContext,
          "card",
          "org",
        ),
      ).toBe(false);
      expect(
        await isCommentHidden(
          { ...caller, storage: {} } as StudioContext,
          "comment",
          "org",
        ),
      ).toBe(false);
    }
  });
});

describe("boardEventForListener", () => {
  const event = (type: string, data: unknown) => ({
    id: "evt",
    type,
    source: "task-board",
    subject: "card",
    data,
    time: "2026-01-01T00:00:00.000Z",
  });

  it("removes a card whose projects the event doesn't say", () => {
    const update = event(TASK_BOARD_ITEM_UPDATED_EVENT, { title: "a card" });
    expect(boardEventForListener(hidden, update)).toEqual({
      ...update,
      type: TASK_BOARD_ITEM_DELETED_EVENT,
      data: { id: "card" },
    });
    expect(boardEventForListener(new Set(), update)).toBe(update);
  });

  it("drops pull requests whose card the event doesn't say", () => {
    for (const data of [{ prs: [] }, undefined]) {
      const update = event(TASK_BOARD_ITEM_PRS_UPDATED_EVENT, data);
      expect(boardEventForListener(hidden, update)).toBeNull();
      expect(boardEventForListener(new Set(), update)).toBe(update);
    }
  });

  it("leaves other events alone", () => {
    const other = event("task-board.sprints.updated", undefined);
    expect(boardEventForListener(hidden, other)).toBe(other);
  });
});
