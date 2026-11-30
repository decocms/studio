import { describe, expect, it } from "bun:test";
import { legacyGoals } from "./experiment-analytics";

describe("legacyGoals", () => {
  it("counts purchase when nothing is configured", () => {
    expect(legacyGoals([], [], "visitors")).toEqual({
      goals: ["purchase"],
      statsGoal: "purchase",
    });
  });

  it("puts purchase first and dedupes asked and saved goals", () => {
    expect(
      legacyGoals(
        ["add_to_cart", "purchase"],
        ["login", "add_to_cart"],
        "visitors",
      ).goals,
    ).toEqual(["purchase", "add_to_cart", "login"]);
  });

  it("drops visitors, the baseline every query already counts", () => {
    expect(legacyGoals(["visitors"], ["visitors"], "visitors").goals).toEqual([
      "purchase",
    ]);
  });

  it("compares goalOnDash when it is one of the goals, else purchase", () => {
    expect(legacyGoals([], ["Add to cart"], "Add to cart").statsGoal).toBe(
      "Add to cart",
    );
    expect(legacyGoals([], ["login"], "signup").statsGoal).toBe("purchase");
  });

  it("caps at 20 goals and keeps purchase", () => {
    const many = Array.from({ length: 20 }, (_, i) => `goal-${i}`);
    const { goals, statsGoal } = legacyGoals(many, many, "goal-19");
    expect(goals).toHaveLength(20);
    expect(goals[0]).toBe("purchase");
    // goal-19 fell past the cap, so the statistics fall back to purchase.
    expect(statsGoal).toBe("purchase");
  });
});
