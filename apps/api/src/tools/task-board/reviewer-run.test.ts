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
    expect(inProject.instructions).toEndWith(
      "<project-instructions>\nPrices are in cents.\n</project-instructions>",
    );
    expect(inProject.prompt).toBe(plain.prompt);
  });

  // `system` is stored with the run and sent on every turn; the persona is not.
  test("every turn of a review in a project says the review's rules win", () => {
    const plain = review(null).system.split("\n");
    const inProject = review("Merge once checks pass.").system.split("\n");
    const added = inProject.filter((line) => !plain.includes(line));
    expect(added).toHaveLength(1);
    expect(added[0]).toContain("the review's win");
    expect(added[0]).toContain("never merge the pull request");
    // How the review works and is recorded is the same either way.
    expect(inProject.filter((line) => line !== added[0])).toEqual(plain);
  });

  test("a project without instructions changes nothing", () => {
    expect(review(" \n ")).toEqual(review(null));
  });
});
