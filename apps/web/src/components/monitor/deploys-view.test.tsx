import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import type { Deploy } from "./board";
import { DeploysView } from "./deploys-view";

afterEach(cleanup);

const deploy: Deploy = {
  id: "repo:abc",
  kind: "deploy",
  projectId: "project",
  projectTitle: "Storefront",
  at: new Date(Date.now() - 30 * 60_000).toISOString(),
  message: "Speed up the product page",
  author: "dev",
  task: null,
};

describe("DeploysView", () => {
  test("lists what shipped without judging what it did", () => {
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <DeploysView
          deploys={[deploy]}
          history={null}
          orgSlug="org"
          scopeId={null}
        />
      </QueryClientProvider>,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("Speed up the product page");
    expect(text).toContain("Storefront");
    expect(text).not.toMatch(/regress|verdict|improved|measuring|roll back/i);
  });
});
