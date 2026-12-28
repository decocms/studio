import { setupComponentTest } from "../../test/setup";
setupComponentTest();
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { FeedbackIllustration } from "./feedback-illustration";

afterEach(() => {
  cleanup();
  window.localStorage.removeItem("studio:feedback-style");
  window.history.replaceState(null, "", "/");
});

describe("FeedbackIllustration", () => {
  test("shows the capybara scene by default", () => {
    const { container } = render(<FeedbackIllustration kind="offCdn" />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/feedback/fora-da-cdn.jpg",
    );
  });

  test("?feedback=icon swaps the scene for an icon and remembers it", () => {
    window.history.replaceState(null, "", "/?feedback=icon");
    const first = render(<FeedbackIllustration kind="offCdn" />);
    expect(first.container.querySelector("img")).toBeNull();
    expect(first.container.querySelector("svg")).toBeTruthy();
    cleanup();

    window.history.replaceState(null, "", "/");
    const again = render(<FeedbackIllustration kind="noSite" />);
    expect(again.container.querySelector("img")).toBeNull();
  });

  test("?feedback=image goes back to the scene", () => {
    window.localStorage.setItem("studio:feedback-style", "icon");
    window.history.replaceState(null, "", "/?feedback=image");
    const { container } = render(<FeedbackIllustration kind="noSite" />);
    expect(container.querySelector("img")).toBeTruthy();
  });
});
