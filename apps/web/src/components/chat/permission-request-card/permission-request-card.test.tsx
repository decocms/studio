import { setupComponentTest } from "../../../../test/setup";
setupComponentTest();

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

type Session = { isPending: boolean; data: { user: { id: string } } | null };
let session: Session = { isPending: false, data: null };

mock.module("@/lib/auth-client", () => ({
  authClient: { useSession: () => session },
}));

const { MemoizedMarkdown } = await import("../markdown.tsx");

const LINK =
  "https://studio.example.com/permission-request/org_example/prq_example";
const TEXT = `Approve it here: [open the request](${LINK})`;

type Status = "pending" | "approved" | "denied" | "expired";

function requestOf(
  status: Status,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "prq_example",
    kind: "temporary_grant",
    status,
    permissions: {
      self: ["CMS_READ", "CMS_PUBLISH"],
      conn_example: ["*"],
    },
    reason: "Publish the reviewed draft",
    duration_seconds: 3600,
    target_role: null,
    expires_at: "2030-01-01T00:00:00.000Z",
    created_at: "2030-01-01T00:00:00.000Z",
    decided_at: null,
    requester: { id: "user_bot", name: "Example bot", email: null },
    decided_by: null,
    granted_key: null,
    ...overrides,
  };
}

type Handler = (tool: string, body: Record<string, unknown>) => Response;
let handler: Handler;
const calls: Array<{ tool: string; body: Record<string, unknown> }> = [];
const realFetch = globalThis.fetch;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function serve(get: Record<string, unknown> | Response) {
  handler = () =>
    get instanceof Response
      ? get
      : json({ target_role_permissions: null, ...get });
}

beforeEach(() => {
  calls.length = 0;
  session = { isPending: false, data: { user: { id: "user_1" } } };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const tool = url.split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ tool, body });
    return handler(tool, body);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function renderMarkdown(text = TEXT, permissionRequestCards = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(
    <MemoizedMarkdown
      id="msg"
      text={text}
      permissionRequestCards={permissionRequestCards}
    />,
    { wrapper },
  );
}

// `screen` binds to the document at import, before happy-dom registers.
const screen = () => within(document.body);
const card = () => screen().findByTestId("permission-request-card");
const status = () => screen().getByTestId("permission-request-status");

describe("PermissionRequestCard", () => {
  it("shows a compact skeleton while loading", async () => {
    handler = () => new Response(new ReadableStream()); // never settles
    renderMarkdown();
    expect(
      await screen().findByRole("status", {
        name: "Loading permission request…",
      }),
    ).toBeInTheDocument();
    expect(
      screen().queryByRole("link", { name: "open the request" }),
    ).toBeNull();
  });

  it("shows a pending request with Approve / Deny to someone who may decide", async () => {
    serve({ request: requestOf("pending"), can_decide: true });
    renderMarkdown();
    await card();
    expect(status()).toHaveTextContent("Pending");
    expect(screen().getByText("Temporary access · 1 hour")).toBeInTheDocument();
    expect(screen().getByText("Read the site (CMS_READ)")).toBeInTheDocument();
    expect(
      screen().getByText("Publish to the site (CMS_PUBLISH)"),
    ).toBeInTheDocument();
    expect(screen().getByText("Studio tools")).toBeInTheDocument();
    expect(
      screen().getByText(/All tools of\s+conn_example/),
    ).toBeInTheDocument();
    expect(
      screen().getByText("Publish the reviewed draft"),
    ).toBeInTheDocument();
    expect(
      screen().getByRole("button", { name: "Approve" }),
    ).toBeInTheDocument();
    expect(screen().getByRole("button", { name: "Deny" })).toBeInTheDocument();
    expect(
      screen().getByRole("link", { name: /Open details/ }),
    ).toHaveAttribute("href", LINK);
    expect(calls[0]).toEqual({
      tool: "PERMISSION_REQUEST_GET",
      body: { id: "prq_example" },
    });
  });

  it("shows a pending request without buttons to someone who can't decide", async () => {
    serve({ request: requestOf("pending"), can_decide: false });
    renderMarkdown();
    await card();
    expect(status()).toHaveTextContent("Pending");
    expect(screen().queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen().queryByRole("button", { name: "Deny" })).toBeNull();
  });

  it("shows a role grant with its role", async () => {
    serve({
      request: requestOf("pending", {
        kind: "role_grant",
        duration_seconds: null,
        target_role: "bot-extras",
      }),
      can_decide: false,
    });
    renderMarkdown();
    await card();
    expect(screen().getByText("Role change · bot-extras")).toBeInTheDocument();
  });

  it.each([
    ["approved", {}, "Approved"],
    [
      "approved",
      {
        granted_key: {
          id: "key_example",
          expires_at: null,
          claimed: true,
        },
      },
      "Approved · key claimed",
    ],
    ["denied", {}, "Denied"],
    ["expired", {}, "Expired"],
  ] as const)("shows a %s request %#", async (state, overrides, label) => {
    serve({ request: requestOf(state, overrides), can_decide: false });
    renderMarkdown();
    await card();
    expect(status()).toHaveTextContent(label);
    expect(screen().queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it.each([
    ["not found", json({ error: "Permission request not found." }, 400)],
    ["no access", json({ error: "Forbidden" }, 403)],
    ["server error", json({ error: "boom" }, 500)],
  ])("falls back to the plain link when it can't load (%s)", async (_, res) => {
    serve(res);
    renderMarkdown();
    const link = await screen().findByRole("link", {
      name: "open the request",
    });
    expect(link).toHaveAttribute("href", LINK);
    expect(screen().queryByTestId("permission-request-card")).toBeNull();
  });

  it("falls back to the plain link on a network error", async () => {
    handler = () => {
      throw new TypeError("Failed to fetch");
    };
    renderMarkdown();
    expect(
      await screen().findByRole("link", { name: "open the request" }),
    ).toBeInTheDocument();
  });

  it("falls back to the plain link when signed out", async () => {
    session = { isPending: false, data: null };
    serve({ request: requestOf("pending"), can_decide: true });
    renderMarkdown();
    expect(
      await screen().findByRole("link", { name: "open the request" }),
    ).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it("shows the new status after deciding", async () => {
    handler = (tool, body) =>
      tool === "PERMISSION_REQUEST_DECIDE"
        ? json({
            request: requestOf(
              body.decision === "approve" ? "approved" : "denied",
            ),
          })
        : json({
            request: requestOf("pending"),
            can_decide: true,
            target_role_permissions: null,
          });
    renderMarkdown();
    await card();
    fireEvent.click(screen().getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(status()).toHaveTextContent("Approved"));
    expect(screen().queryByRole("button", { name: "Approve" })).toBeNull();
    expect(calls.at(-1)).toEqual({
      tool: "PERMISSION_REQUEST_DECIDE",
      body: { id: "prq_example", decision: "approve" },
    });
  });

  it("shows an error and where it stands when deciding fails", async () => {
    let decided = false;
    handler = (tool) => {
      if (tool === "PERMISSION_REQUEST_DECIDE") {
        decided = true;
        return json({ error: "Someone decided this request first." }, 409);
      }
      return json({
        request: requestOf(decided ? "denied" : "pending"),
        can_decide: !decided,
        target_role_permissions: null,
      });
    };
    renderMarkdown();
    await card();
    fireEvent.click(screen().getByRole("button", { name: "Approve" }));
    expect(await screen().findByRole("alert")).toHaveTextContent(
      "Someone decided this request first.",
    );
    await waitFor(() => expect(status()).toHaveTextContent("Denied"));
  });
});

describe("permission request links in markdown", () => {
  it("leaves the link alone where cards are off (user messages)", async () => {
    serve({ request: requestOf("pending"), can_decide: true });
    renderMarkdown(TEXT, false);
    expect(
      screen().getByRole("link", { name: "open the request" }),
    ).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it("leaves links inside code alone", () => {
    serve({ request: requestOf("pending"), can_decide: true });
    const { container } = renderMarkdown(
      `\`${LINK}\`\n\n\`\`\`text\n${LINK}\n\`\`\``,
    );
    expect(container.querySelector("a")).toBeNull();
    expect(screen().queryByTestId("permission-request-card")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("turns a bare URL into the card", async () => {
    serve({ request: requestOf("pending"), can_decide: false });
    renderMarkdown(`Approve it here: ${LINK}`);
    expect(await card()).toBeInTheDocument();
  });

  it("leaves other links alone", () => {
    renderMarkdown("[settings](https://studio.example.com/settings)");
    expect(
      screen().getByRole("link", { name: "settings" }),
    ).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });
});
