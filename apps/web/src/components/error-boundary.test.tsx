import { setupComponentTest } from "../../test/setup"; // happy-dom + jest-dom matchers
setupComponentTest();
import { describe, expect, it } from "bun:test";
import { render } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ErrorBoundary, isChunkLoadError } from "./error-boundary";

function Throws({ error }: { error: Error }): React.ReactElement {
  throw error;
}

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}

const staleChunk = new TypeError(
  "Failed to fetch dynamically imported module: https://example.test/assets/monitoring-abc123.js",
);

describe("isChunkLoadError", () => {
  it("recognizes a stale lazy chunk", () => {
    expect(isChunkLoadError(staleChunk)).toBe(true);
  });

  it("ignores other errors and null", () => {
    expect(isChunkLoadError(new Error("boom"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});

describe("ErrorBoundary", () => {
  it("shows the new-version notice for a stale chunk, even with a custom fallback", () => {
    const { getByRole, queryByText } = render(
      <ErrorBoundary fallback={<p>custom fallback</p>}>
        <Throws error={staleChunk} />
      </ErrorBoundary>,
      { wrapper },
    );
    expect(getByRole("button", { name: /refresh|atualizar/i })).toBeVisible();
    expect(queryByText("custom fallback")).not.toBeInTheDocument();
    expect(queryByText(/Failed to fetch/)).not.toBeInTheDocument();
  });

  it("keeps the generic fallback for other errors", () => {
    const { getByText } = render(
      <ErrorBoundary>
        <Throws error={new Error("boom")} />
      </ErrorBoundary>,
      { wrapper },
    );
    expect(getByText("boom")).toBeVisible();
  });
});
