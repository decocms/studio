import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { describe, expect, mock, test } from "bun:test";
import { fireEvent, render, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ExperimentGoalsEditor } from "./experiment-goals-editor";

/** `screen` binds to the document at import; this reads it when called. */
const body = () => within(document.body);

function renderEditor(goals: string[] = [], saving = false) {
  const onSave = mock((_goals: string[]) => {});
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ExperimentGoalsEditor goals={goals} saving={saving} onSave={onSave} />
    </QueryClientProvider>,
  );
  return onSave;
}

const field = () => body().getByLabelText("Event name") as HTMLInputElement;

/** Enter in the field submits its form, as the Add button does. */
function addWithEnter(value: string) {
  field().value = value;
  fireEvent.submit(field().form!);
}

const saveButton = () =>
  body().getByRole("button", { name: "Save goals" }) as HTMLButtonElement;
const listed = () =>
  body()
    .queryAllByRole("listitem")
    .map((li) => li.firstChild?.textContent);

describe("ExperimentGoalsEditor", () => {
  test("lists the saved goals and marks the first as the compared one", () => {
    renderEditor(["purchase", "login"]);
    expect(listed()).toEqual(["purchase", "login"]);
    const [first, second] = body().getAllByRole("listitem");
    expect(within(first!).queryByText("compared")).toBeTruthy();
    expect(within(second!).queryByText("compared")).toBeNull();
  });

  test("has nothing to save until the list changes", () => {
    renderEditor(["purchase"]);
    expect(saveButton().disabled).toBe(true);
  });

  test("adds a goal with Enter and saves the whole list", () => {
    const onSave = renderEditor(["purchase"]);
    addWithEnter("  eta_details_clicked ");
    expect(listed()).toEqual(["purchase", "eta_details_clicked"]);
    expect(field().value).toBe("");
    fireEvent.click(saveButton());
    expect(onSave).toHaveBeenCalledWith(["purchase", "eta_details_clicked"]);
  });

  test("adds with the button too, ignoring a blank name", () => {
    renderEditor();
    const add = body().getByRole("button", { name: "Add" });
    field().value = "   ";
    fireEvent.click(add);
    expect(listed()).toEqual([]);
    field().value = "add_to_cart";
    fireEvent.click(add);
    expect(listed()).toEqual(["add_to_cart"]);
  });

  test("does not list a goal twice, nor visitors", () => {
    renderEditor(["purchase"]);
    addWithEnter("purchase");
    addWithEnter("visitors");
    expect(listed()).toEqual(["purchase"]);
    expect(saveButton().disabled).toBe(true);
  });

  test("removes a goal and saves without it", () => {
    const onSave = renderEditor(["purchase", "login"]);
    fireEvent.click(body().getByRole("button", { name: "Remove purchase" }));
    expect(listed()).toEqual(["login"]);
    fireEvent.click(saveButton());
    expect(onSave).toHaveBeenCalledWith(["login"]);
  });

  test("saves an empty list, so the results fall back to purchase", () => {
    const onSave = renderEditor(["login"]);
    fireEvent.click(body().getByRole("button", { name: "Remove login" }));
    fireEvent.click(saveButton());
    expect(onSave).toHaveBeenCalledWith([]);
  });

  test("stops taking names at the server's limit", () => {
    const full = Array.from({ length: 20 }, (_, i) => `goal_${i}`);
    renderEditor(full);
    expect(field().disabled).toBe(true);
    expect(
      (body().getByRole("button", { name: "Add" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("holds the save while one is in flight", () => {
    renderEditor(["purchase"], true);
    addWithEnter("login");
    expect(saveButton().disabled).toBe(true);
  });
});
