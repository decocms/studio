import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { describe, expect, it, mock } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const deletes: { virtualMcpId: string; url: string }[] = [];

mock.module("@/hooks/use-file-picker", () => ({
  useVtexMediaDelete: () => ({
    isPending: false,
    mutate: (
      input: { virtualMcpId: string; url: string },
      options: { onSuccess: (result: string) => void },
    ) => {
      deletes.push(input);
      options.onSuccess("deleted");
    },
  }),
}));

const { VtexFileRow } = await import("./vtex-file-row");

const URL =
  "https://storea.vtexassets.com/assets/vendor.deco-media/images/hero-1a2b3c4d___0123456789abcdef0123456789abcdef.png";

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);

describe("VtexFileRow", () => {
  it("deletes only after the editor confirms, then clears the field", async () => {
    let cleared = 0;
    const view = render(
      <VtexFileRow
        url={URL}
        virtualMcpId="proj-1"
        onDeleted={() => cleared++}
      />,
      { wrapper },
    );

    fireEvent.click(view.getByRole("button", { name: "Delete from VTEX" }));
    expect(deletes).toEqual([]);
    expect(
      await view.findByText(/Every other page that uses it/),
    ).toBeInTheDocument();

    fireEvent.click(view.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(cleared).toBe(1));
    expect(deletes).toEqual([{ virtualMcpId: "proj-1", url: URL }]);
  });

  it("does nothing when the editor cancels", async () => {
    deletes.length = 0;
    const view = render(
      <VtexFileRow url={URL} virtualMcpId="proj-1" onDeleted={() => {}} />,
      { wrapper },
    );
    fireEvent.click(view.getByRole("button", { name: "Delete from VTEX" }));
    fireEvent.click(await view.findByRole("button", { name: "Cancel" }));
    expect(deletes).toEqual([]);
  });
});
