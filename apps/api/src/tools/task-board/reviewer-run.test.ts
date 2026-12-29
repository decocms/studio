import { describe, expect, test } from "bun:test";
import { buildReviewerPrompt } from "./reviewer-run";

const review = (projectInstructions: string | null) =>
  buildReviewerPrompt({
    task: { id: "tbi_1", title: "Add a page", description: null, repo: null },
    kind: "reviewer",
    repo: null,
    pinnedRepo: null,
    priorReviewAt: 0,
    reviewToken: "token",
    projectInstructions,
  });

describe("buildReviewerPrompt", () => {
  test("a project's instructions follow the reviewer's own, marked as context", () => {
    const plain = review(null);
    const inProject = review("  Prices are in cents.\n");
    expect(inProject.instructions).toStartWith(plain.instructions);
    const added = inProject.instructions.slice(plain.instructions.length);
    expect(added).toContain("not for this review");
    expect(added).toEndWith(
      "<project-instructions>\nPrices are in cents.\n</project-instructions>",
    );
    // How the review works and is recorded is the same either way.
    expect(inProject.system).toBe(plain.system);
    expect(inProject.prompt).toBe(plain.prompt);
  });

  test("a project without instructions changes nothing", () => {
    expect(review(" \n ")).toEqual(review(null));
  });
});
