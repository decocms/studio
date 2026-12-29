import { describe, expect, test } from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import { agentMayTakeCard, agentMayTakeCardOfChat } from "./auto-pickup";

const project = (
  id: string,
  repo: string,
  boardAutoPickup?: boolean | null,
) => ({
  id,
  metadata: {
    boardAutoPickup,
    repository: {
      url: `https://github.com/${repo}`,
      owner: repo.split("/")[0],
      name: repo.split("/")[1],
    },
  },
});

/** An org with `projects`, whose only card is `cardOf`'s. Records which
 *  projects the card was looked up in. */
function orgWith(projects: ReturnType<typeof project>[], cardOf?: string) {
  const asked: { id: string; repo: string | null }[] = [];
  const ctx = {
    storage: {
      virtualMcps: {
        list: async () => projects,
        findById: async (id: string) =>
          projects.find((p) => p.id === id) ?? null,
      },
      taskBoardAnalytics: {
        isProjectCard: async (p: { id: string; repo: string | null }) => {
          asked.push(p);
          return p.id === cardOf;
        },
      },
    },
  } as unknown as StudioContext;
  return { ctx, asked };
}

describe("agentMayTakeCard", () => {
  test("takes any card while no project turned it off", async () => {
    const { ctx, asked } = orgWith(
      [
        project("vir_a", "acme/a"),
        project("vir_b", "acme/b", null),
        project("vir_c", "acme/c", true),
      ],
      "vir_a",
    );
    expect(await agentMayTakeCard(ctx, "org-1", "card-1")).toBe(true);
    expect(asked).toEqual([]);
  });

  test("leaves a card of a project that turned it off, and only those", async () => {
    const projects = [
      project("vir_open", "acme/open"),
      project("vir_record", "acme/record", false),
    ];
    const off = orgWith(projects, "vir_record");
    expect(await agentMayTakeCard(off.ctx, "org-1", "card-1")).toBe(false);
    expect(off.asked).toEqual([{ id: "vir_record", repo: "acme/record" }]);

    const on = orgWith(projects, "vir_open");
    expect(await agentMayTakeCard(on.ctx, "org-1", "card-1")).toBe(true);
  });

  test("does not go by a repository two projects share", async () => {
    const { ctx, asked } = orgWith([
      project("vir_open", "acme/store"),
      project("vir_record", "acme/store", false),
    ]);
    expect(await agentMayTakeCard(ctx, "org-1", "card-1")).toBe(true);
    expect(asked).toEqual([{ id: "vir_record", repo: null }]);
  });
});

test("a card made for a chat follows the chat's project", async () => {
  const { ctx } = orgWith([
    project("vir_open", "acme/open"),
    project("vir_record", "acme/record", false),
  ]);
  const mayTake = (id?: string) => agentMayTakeCardOfChat(ctx, "org-1", id);
  expect(await mayTake("vir_record")).toBe(false);
  expect(await mayTake("vir_open")).toBe(true);
  expect(await mayTake("vir_gone")).toBe(true);
  expect(await mayTake(undefined)).toBe(true);
});
