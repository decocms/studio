import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { describe, expect, it } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import type { TaskBoardItem } from "./config";
import { type SaveCard, useCardForm } from "./use-card-form";

const CARD = {
  title: "Fix the checkout",
  description: "Broken",
  status: "triage",
  priority: "medium",
  type: "bug",
  assigneeId: null,
  repo: null,
  virtualMcpId: null,
  dueDate: null,
  tags: [],
  sprintId: null,
  updatedAt: "2026-01-01T00:00:01.000Z",
} as unknown as TaskBoardItem;

/** An open card. Saves are listed, and wait for their answer. */
function openCard() {
  let card = CARD;
  const saves: {
    changes: Parameters<SaveCard>[0];
    answer: (savedAt: string | null) => Promise<void>;
  }[] = [];
  const onSave: SaveCard = (changes) =>
    new Promise((resolve) => {
      const answer = (savedAt: string | null) =>
        act(async () => resolve(savedAt));
      saves.push({ changes, answer });
    });
  const { result, rerender } = renderHook(() => useCardForm(card, onSave));
  return {
    saves,
    form: () => result.current.form,
    /** The card changes in Studio, `second` seconds into it. */
    receive: (second: number, change: Partial<TaskBoardItem>) => {
      card = { ...card, ...change, updatedAt: at(second) };
      rerender();
    },
    pick: (change: Parameters<typeof result.current.patch>[0]) =>
      act(() => result.current.patch(change, false)),
    type: (field: "title" | "description", text: string) =>
      act(() => {
        result.current.enterField(field);
        result.current.patch({ [field]: text }, true);
      }),
    /** What the pause after typing does. */
    flush: () => act(() => result.current.flush()),
    leave: () => act(() => result.current.leaveField()),
    enter: (field: "title" | "description") =>
      act(() => result.current.enterField(field)),
  };
}

const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;

describe("useCardForm", () => {
  it("shows the card as others change it, and the person's change over it", async () => {
    const card = openCard();
    card.pick({ priority: "high" });
    card.receive(2, { title: "Fix the cart", status: "in_review" });
    expect(card.form()).toMatchObject({
      title: "Fix the cart",
      status: "in_review",
      priority: "high",
    });
  });

  it("sends only what the person changed", () => {
    const card = openCard();
    card.pick({ priority: "high" });
    card.pick({ repo: "acme/store", virtualMcpId: "vir_store" });
    card.type("title", " Fix the cart ");
    card.type("description", " ");
    card.leave();
    expect(card.saves.map((save) => save.changes)).toEqual([
      { priority: "high" },
      { repo: "acme/store", virtualMcpId: "vir_store" },
      { title: "Fix the cart", description: null },
    ]);
  });

  it("sends no blank title", () => {
    const card = openCard();
    card.type("title", " ");
    card.leave();
    expect(card.saves).toEqual([]);
  });

  it("shows a saved change until the card has it, then the card", async () => {
    const card = openCard();
    card.pick({ tagIds: ["tag_urgent"] });
    await card.saves[0]?.answer(at(2));
    expect(card.form()?.tagIds).toEqual(["tag_urgent"]);
    card.receive(3, {});
    expect(card.form()?.tagIds).toEqual([]);
  });

  it("keeps the text of the field the person is in until they leave it", async () => {
    const card = openCard();
    card.type("description", "Broken on ");
    card.flush();
    expect(card.saves[0]?.changes).toEqual({ description: "Broken on" });
    card.receive(2, { description: "Broken on" });
    await card.saves[0]?.answer(at(2));
    expect(card.form()?.description).toBe("Broken on ");
    card.receive(3, { description: "Fixed" });
    expect(card.form()?.description).toBe("Broken on ");
    card.leave();
    expect(card.form()?.description).toBe("Fixed");
    card.enter("description");
    expect(card.form()?.description).toBe("Fixed");
    expect(card.saves).toHaveLength(1);
  });

  it("takes back a refused pick, and sends refused text again", async () => {
    const card = openCard();
    card.pick({ status: "done" });
    await card.saves[0]?.answer(null);
    expect(card.form()?.status).toBe("triage");

    card.type("title", "Fix the cart");
    card.leave();
    await card.saves[1]?.answer(null);
    expect(card.form()?.title).toBe("Fix the cart");
    card.leave();
    expect(card.saves[2]?.changes).toEqual({ title: "Fix the cart" });
  });

  it("doesn't send refused text again over newer text", async () => {
    const card = openCard();
    card.type("title", "Fix the cart");
    card.flush();
    card.type("title", "Fix the cart page");
    card.leave();
    await card.saves[1]?.answer(at(2));
    await card.saves[0]?.answer(null);
    card.leave();
    expect(card.form()?.title).toBe("Fix the cart page");
    expect(card.saves).toHaveLength(2);
  });
});
