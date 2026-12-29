import { setupComponentTest } from "../../../../test/setup";
setupComponentTest();

import { fireEvent, render, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "bun:test";
import { useForm } from "react-hook-form";
import type { VirtualMcpFormData } from "../types";
import { BoardSettings } from "./board-settings";

function Harness({ onSave }: { onSave: (value: unknown) => void }) {
  const form = useForm<VirtualMcpFormData>({
    defaultValues: { metadata: {} } as unknown as VirtualMcpFormData,
  });
  return (
    <BoardSettings
      form={form}
      onCommit={async () => onSave(form.getValues("metadata.boardAutoPickup"))}
    />
  );
}

it("is on until the project turns it off, and saves each choice", () => {
  const saved: unknown[] = [];
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness onSave={(value) => saved.push(value)} />
    </QueryClientProvider>,
  );
  const toggle = within(document.body).getByRole("switch", {
    name: "Super Agent picks up cards on its own",
  });
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  expect(toggle).toBeChecked();
  expect(saved).toEqual([false, true]);
});
