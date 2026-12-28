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
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { en } from "@/i18n/en/index.ts";
import * as realStudioTools from "@/lib/studio-tools";
import * as realSdk from "@/sdk";

interface Call {
  name: string;
  input: Record<string, unknown>;
}

const state = {
  calls: [] as Call[],
  createError: null as string | null,
};

const restore = {
  studioTools: { ...realStudioTools },
  sdk: { ...realSdk },
};
afterAll(() => {
  mock.module("@/lib/studio-tools", () => restore.studioTools);
  mock.module("@/sdk", () => restore.sdk);
});

const jiraConnection = {
  id: "conn_jira",
  source: "jira",
  external_id: "example.atlassian.net",
  name: "example.atlassian.net",
  kind: "api_token",
  created_by: null,
  created_at: "2026-11-01T00:00:00.000Z",
  updated_at: "2026-11-01T00:00:00.000Z",
  last_event_at: null,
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
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ConnectDialog open onOpenChange={() => {}} onCreated={onCreated} />
    </QueryClientProvider>,
  );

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

  test("sends the credential, then picks boards without a token dialog", async () => {
    const onCreated = mock(() => {});
    open(onCreated);
    fill();
    fireEvent.click(
      body().getByRole("button", { name: en["channels.form.submit"] }),
    );
    await waitFor(() =>
      expect(body().getByText("Example board")).toBeInTheDocument(),
    );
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
