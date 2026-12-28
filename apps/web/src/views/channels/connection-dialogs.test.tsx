import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import { en } from "@/i18n/en/index.ts";
import * as realStudioTools from "@/lib/studio-tools";
import * as realSdk from "@/sdk";
import type { Connection } from "./connection-dialogs.tsx";

interface Call {
  name: string;
  input: Record<string, unknown>;
}

const state = {
  calls: [] as Call[],
  createError: null as string | null,
  /** When Jira first called the connection's webhook. */
  verifiedAt: null as string | null,
};

const restore = {
  studioTools: { ...realStudioTools },
  sdk: { ...realSdk },
};
afterAll(() => {
  mock.module("@/lib/studio-tools", () => restore.studioTools);
  mock.module("@/sdk", () => restore.sdk);
});

const WEBHOOK_URL = "https://studio.example.com/webhook";

const jiraConnection: Connection = {
  id: "conn_jira",
  source: "jira",
  external_id: "example.atlassian.net",
  name: "example.atlassian.net",
  kind: "api_token",
  created_by: null,
  created_at: "2026-11-01T00:00:00.000Z",
  updated_at: "2026-11-01T00:00:00.000Z",
  last_event_at: null,
  webhook_verified_at: null,
  virtual: false,
  credential: "org-integration",
};

mock.module("@/lib/studio-tools", () => ({
  ...restore.studioTools,
  useStudioTools: () => ({
    call: async (name: string, input: Record<string, unknown>) => {
      state.calls.push({ name, input });
      if (name === "CHANNELS_CONNECTION_CREATE") {
        if (state.createError) throw new Error(state.createError);
        return { connection: jiraConnection };
      }
      if (name === "CHANNELS_CONNECTION_GET") {
        return {
          connection: {
            ...jiraConnection,
            webhook_verified_at: state.verifiedAt,
          },
        };
      }
      if (name === "CHANNELS_ACTION_CALL" && input.tool === "webhook_setup") {
        return {
          result: {
            webhook_url: WEBHOOK_URL,
            signing_secret: "secret-example",
          },
        };
      }
      if (name === "CHANNELS_ACTION_LIST") {
        return {
          actions: ["list_boards", "save_board_selection"].map((a) => ({
            name: a,
            description: null,
            scope: "channels:manage",
            owner_only: false,
            input_schema: {},
          })),
          owner: null,
        };
      }
      if (name === "CHANNELS_ACTION_CALL" && input.tool === "list_boards") {
        return {
          result: {
            boards: [
              {
                id: "1",
                name: "Example board",
                type: "scrum",
                project_key: "EX",
                project_name: "Example",
                selected: false,
              },
            ],
            truncated: false,
          },
        };
      }
      return {};
    },
  }),
}));
mock.module("@/sdk", () => ({
  ...restore.sdk,
  useProjectContext: () => ({
    org: { id: "org_example", slug: "example", name: "Example" },
  }),
}));

// The dialog renders in a portal, outside what `render` returns.
const body = () => within(document.body);

const { ConnectDialog, connectInput } = await import(
  "./connection-dialogs.tsx"
);
const { JiraWebhook } = await import("./jira-panel.tsx");

const show = (children: ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {children}
    </QueryClientProvider>,
  );

const fields = {
  externalId: "",
  name: "",
  siteUrl: "example.atlassian.net",
  email: "alice@example.com",
  apiToken: "token-example",
};

describe("connectInput", () => {
  test("Jira sends the site's credential, trimmed, and no account id", () => {
    expect(
      connectInput("jira", {
        ...fields,
        siteUrl: " https://example.atlassian.net ",
        email: " alice@example.com",
        externalId: "ignored",
        name: "ignored",
      }),
    ).toEqual({
      source: "jira",
      credentials: {
        site_url: "https://example.atlassian.net",
        email: "alice@example.com",
        api_token: "token-example",
      },
    });
  });

  test("Jira waits for a site, an email and a token", () => {
    expect(connectInput("jira", { ...fields, siteUrl: "" })).toBeNull();
    expect(connectInput("jira", { ...fields, siteUrl: "example" })).toBeNull();
    expect(connectInput("jira", { ...fields, email: "alice" })).toBeNull();
    expect(connectInput("jira", { ...fields, apiToken: "  " })).toBeNull();
  });

  test("a worker's source sends its account id", () => {
    expect(connectInput("slack", { ...fields, externalId: "" })).toBeNull();
    expect(
      connectInput("slack", { ...fields, externalId: " T01 ", name: "" }),
    ).toEqual({ source: "slack", external_id: "T01", name: undefined });
  });

  test("a deco.chat bot sends only its name", () => {
    expect(
      connectInput("chat", { ...fields, externalId: "ignored", name: " Bot " }),
    ).toEqual({ source: "chat", name: "Bot" });
    expect(connectInput("chat", { ...fields, name: "" })).toEqual({
      source: "chat",
      name: undefined,
    });
  });
});

const open = (onCreated = () => {}) =>
  show(<ConnectDialog open onOpenChange={() => {}} onCreated={onCreated} />);

describe("ConnectDialog: sources", () => {
  const sources = () =>
    body()
      .getAllByRole("radio")
      .map((radio) => (radio as HTMLInputElement).value);

  test("offers what Studio connects itself, and the rest to who runs a worker", () => {
    open();
    expect(sources()).toEqual(["jira", "chat"]);
    fireEvent.click(
      body().getByRole("button", { name: en["channels.form.ownWorker"] }),
    );
    expect(sources()).toEqual([
      "jira",
      "chat",
      "whatsapp",
      "discord",
      "slack",
      "gchat",
      "grain",
      "teams",
    ]);
    fireEvent.click(body().getByRole("radio", { name: /Slack/ }));
    expect(
      body().getByLabelText(en["channels.form.externalId"]),
    ).toBeInTheDocument();
  });
});

describe("ConnectDialog: Jira", () => {
  beforeEach(() => {
    state.calls = [];
    state.createError = null;
    state.verifiedAt = null;
  });

  /**
   * Types into a controlled field. happy-dom doesn't deliver input events to
   * React's change handling, so this calls the field's own `onChange` (as
   * local-url-form.test.tsx does).
   */
  const type = (label: string, value: string) => {
    const element = body().getByLabelText(label);
    const key = Object.keys(element).find((k) => k.startsWith("__reactProps$"));
    const props = (
      element as unknown as Record<string, { onChange?: unknown }>
    )[key ?? ""];
    const onChange = props?.onChange as
      | ((event: { target: { value: string } }) => void)
      | undefined;
    if (!onChange) throw new Error("not a controlled field");
    act(() => onChange({ target: { value } }));
  };

  const fill = () => {
    fireEvent.click(body().getByRole("radio", { name: /Jira/ }));
    type(en["channels.jira.siteUrl"], "example.atlassian.net");
    type(en["channels.jira.email"], "alice@example.com");
    type(en["channels.jira.apiToken"], "token-example");
  };

  test("asks for the site, email and token, with Atlassian's token page", () => {
    open();
    fireEvent.click(body().getByRole("radio", { name: /Jira/ }));
    expect(body().queryByLabelText(en["channels.form.externalId"])).toBeNull();
    expect(
      body().getByRole("link", { name: en["channels.jira.createToken"] }),
    ).toHaveAttribute(
      "href",
      "https://id.atlassian.com/manage-profile/security/api-tokens",
    );
    expect(
      body().getByRole("button", { name: en["channels.form.submit"] }),
    ).toBeDisabled();
  });

  const check = () =>
    body().getByRole("button", { name: en["channels.jira.webhook.check"] });

  /** Connects the site, up to its webhook's step. */
  const connect = async (onCreated?: () => void) => {
    open(onCreated);
    fill();
    fireEvent.click(
      body().getByRole("button", { name: en["channels.form.submit"] }),
    );
    await waitFor(() =>
      expect(body().getByText(WEBHOOK_URL)).toBeInTheDocument(),
    );
    await waitFor(() => expect(check()).toBeEnabled());
    expect(body().getByText("secret-example")).toBeInTheDocument();
    expect(body().queryByText("Example board")).toBeNull();
  };

  const boards = () =>
    waitFor(() =>
      expect(body().getByText("Example board")).toBeInTheDocument(),
    );

  test("sends the credential, then picks boards once Jira called the webhook, without a token dialog", async () => {
    const onCreated = mock(() => {});
    await connect(onCreated);
    fireEvent.click(check());
    await waitFor(() => expect(check()).toBeEnabled());
    expect(
      body().getByText(en["channels.jira.webhook.waiting"]),
    ).toBeInTheDocument();

    state.verifiedAt = "2026-11-01T00:01:00.000Z";
    fireEvent.click(check());
    await boards();
    expect(
      state.calls.find((c) => c.name === "CHANNELS_CONNECTION_CREATE")?.input,
    ).toEqual({
      source: "jira",
      credentials: {
        site_url: "example.atlassian.net",
        email: "alice@example.com",
        api_token: "token-example",
      },
    });
    expect(onCreated).not.toHaveBeenCalled();
  });

  test("asks again when the window gets focus back", async () => {
    await connect();
    state.verifiedAt = "2026-11-01T00:01:00.000Z";
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await boards();
    act(() => focusManager.setFocused(undefined));
  });

  test("shows the server's error as it is", async () => {
    state.createError = "Could not authenticate with Jira: 401 Unauthorized";
    open();
    fill();
    fireEvent.click(
      body().getByRole("button", { name: en["channels.form.submit"] }),
    );
    await waitFor(() =>
      expect(body().getByRole("alert").textContent).toBe(
        "Could not authenticate with Jira: 401 Unauthorized",
      ),
    );
  });
});

describe("JiraWebhook", () => {
  test("is open until Jira called it", async () => {
    const { unmount } = show(<JiraWebhook connection={jiraConnection} />);
    await waitFor(() =>
      expect(body().getByText(WEBHOOK_URL)).toBeInTheDocument(),
    );
    unmount();

    show(
      <JiraWebhook
        connection={{
          ...jiraConnection,
          webhook_verified_at: "2026-11-01T00:01:00.000Z",
        }}
      />,
    );
    expect(
      body().getByText(en["channels.jira.webhook.title"]),
    ).toBeInTheDocument();
    expect(body().queryByText(WEBHOOK_URL)).toBeNull();
  });
});
