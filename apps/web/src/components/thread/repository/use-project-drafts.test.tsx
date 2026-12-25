import { setupComponentTest } from "../../../../test/setup";
setupComponentTest();

import { afterEach, describe, expect, it, mock } from "bun:test";
import { sleep } from "@decocms/shared/std";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { ProjectContextProvider } from "@/sdk/context/project-context";
import { useCodeDraftBranches } from "./use-project-drafts";

const org = { id: "org_1", name: "Org", slug: "org", logo: null };

function Wrapper({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={client}>
      <ProjectContextProvider org={org} project={{ id: org.id, slug: "_org" }}>
        {children}
      </ProjectContextProvider>
    </QueryClientProvider>
  );
}

describe("useCodeDraftBranches", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // Entering a project asks about the drafts of the shared list's chats. When
  // it resumes none of them it asks about the project's own chats, often on
  // the same drafts, for as long as the first answer stands. A second read
  // would take that answer back, and the two would go on without end.
  it("reads the same branches once, however many ask", async () => {
    const request = mock(async () => {
      await sleep(10);
      return Response.json({
        drafts: [{ branch: "draft-1", runtime: "sandbox" }],
        cmsDrafts: [],
        nextCursor: null,
      });
    });
    globalThis.fetch = request as unknown as typeof fetch;

    const { result } = renderHook(
      () => {
        const shared = useCodeDraftBranches("vir_1", ["draft-1"]);
        const own = useCodeDraftBranches("vir_1", shared ? ["draft-1"] : []);
        return { shared, own };
      },
      { wrapper: Wrapper },
    );

    const codeDrafts = new Set(["draft-1"]);
    await waitFor(() =>
      expect(result.current).toEqual({ shared: codeDrafts, own: codeDrafts }),
    );
    expect(request).toHaveBeenCalledTimes(1);
  });
});
