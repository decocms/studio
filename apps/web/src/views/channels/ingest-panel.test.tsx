import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as realStudioTools from "@/lib/studio-tools";
import * as realSdk from "@/sdk";
import type { Connection } from "./connection-dialogs.tsx";

interface Call {
  name: string;
  input: { tool?: string; arguments?: Record<string, unknown> };
}

const state = {
  actions: [] as string[],
  answers: {} as Record<string, unknown>,
  calls: [] as Call[],
};

const restore = {
  studioTools: { ...realStudioTools },
  sdk: { ...realSdk },
};
afterAll(() => {
  mock.module("@/lib/studio-tools", () => restore.studioTools);
  mock.module("@/sdk", () => restore.sdk);
});

mock.module("@/lib/studio-tools", () => ({
  ...restore.studioTools,
  useStudioTools: () => ({
    call: async (name: string, input: Call["input"]) => {
      state.calls.push({ name, input });
      if (name === "CHANNELS_ACTION_LIST") {
        return {
          actions: state.actions.map((a) => ({
            name: a,
            description: null,
            scope: "channels:manage",
            input_schema: {},
          })),
        };
      }
      if (name === "CHANNELS_ACTION_CALL" && input.tool) {
        return { result: state.answers[input.tool] };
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

const { IngestPanel } = await import("./ingest-panel.tsx");

const connection = (source: string): Connection => ({
  id: "conn_example",
  source,
  external_id: "account_example",
  name: "Example account",
  kind: null,
  created_by: null,
  created_at: "2026-11-01T00:00:00.000Z",
  updated_at: "2026-11-01T00:00:00.000Z",
  last_event_at: null,
  virtual: false,
});

const space = (over: Record<string, unknown>) => ({
  id: "spaces/a",
  name: "Project room",
  space_type: "SPACE",
  external_user_allowed: false,
  external_members: 0,
  members: 4,
  last_active_time: null,
  ticked: false,
  indexed: false,
  ...over,
});

function renderPanel(source: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <IngestPanel connection={connection(source)} />
    </QueryClientProvider>,
  );
}

const callsTo = (tool: string) =>
  state.calls.filter(
    (c) => c.name === "CHANNELS_ACTION_CALL" && c.input.tool === tool,
  );

beforeEach(() => {
  state.calls = [];
  state.actions = [
    "list_account_spaces",
    "save_space_selection",
    "set_auto_tick",
  ];
  state.answers = {
    list_account_spaces: {
      spaces: [
        space({ id: "spaces/a", name: "Project room", ticked: true }),
        space({
          id: "spaces/b",
          name: "Client group",
          space_type: "GROUP_CHAT",
          external_members: 2,
          indexed: true,
        }),
        space({
          id: "spaces/c",
          name: "A person",
          space_type: "DIRECT_MESSAGE",
        }),
      ],
    },
    save_space_selection: { selected: 1, ticked: 1, unticked: 1 },
    set_auto_tick: { auto_tick: ["SPACE"] },
  };
});

describe("IngestPanel", () => {
  test("lists the picker with kinds and who else indexes it", async () => {
    const view = renderPanel("gchat");
    await view.findByText("Client group");
    expect(view.getByText("What this connection ingests")).toBeInTheDocument();
    expect(view.getByText("1 of 3 ticked")).toBeInTheDocument();
    expect(
      view.getByText("Already indexed by another connection"),
    ).toBeInTheDocument();
    expect(view.getByText("2 external")).toBeInTheDocument();
    expect(view.getByText(/^DM/)).toBeInTheDocument();
    expect(callsTo("list_account_spaces")[0]?.input.arguments).toEqual({});
  });

  test("filters to rows with external members", async () => {
    const view = renderPanel("gchat");
    await view.findByText("Client group");
    fireEvent.click(view.getByRole("radio", { name: "With external members" }));
    expect(view.queryByText("Project room")).toBeNull();
    expect(view.getByText("Client group")).toBeInTheDocument();
  });

  test("saves the exact ticked set and warns about unticking", async () => {
    const view = renderPanel("gchat");
    await view.findByText("Client group");
    fireEvent.click(view.getByRole("checkbox", { name: /Project room/ }));
    fireEvent.click(view.getByRole("checkbox", { name: /Client group/ }));
    expect(view.getByText("1 to tick, 1 to untick")).toBeInTheDocument();
    expect(
      view.getByText(/Unticked conversations stop being ingested/),
    ).toBeInTheDocument();
    fireEvent.click(view.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(callsTo("save_space_selection")).toHaveLength(1),
    );
    expect(callsTo("save_space_selection")[0]?.input.arguments).toEqual({
      space_ids: ["spaces/b"],
    });
  });

  test("warns when a DM is about to be ticked", async () => {
    const view = renderPanel("gchat");
    await view.findByText("A person");
    expect(view.queryByRole("alert")).toBeNull();
    fireEvent.click(view.getByRole("checkbox", { name: /A person/ }));
    expect(view.getByRole("alert")).toHaveTextContent(
      "Ticked DMs and group chats are stored in this organization",
    );
  });

  test("refresh asks the source first", async () => {
    const view = renderPanel("gchat");
    await view.findByText("Client group");
    fireEvent.click(view.getByRole("button", { name: /Refresh/ }));
    await waitFor(() => expect(callsTo("list_account_spaces")).toHaveLength(2));
    expect(callsTo("list_account_spaces")[1]?.input.arguments).toEqual({
      refresh: true,
    });
  });

  test("Discord lists live, without a refresh argument", async () => {
    state.actions = ["list_bot_channels", "save_channel_selection"];
    state.answers = {
      list_bot_channels: {
        guilds: [
          {
            id: "g1",
            name: "Community",
            icon_url: null,
            channels: [
              {
                id: "c1",
                name: "welcome",
                type: 0,
                category_name: null,
                readable: true,
                selected: false,
              },
            ],
          },
        ],
      },
    };
    const view = renderPanel("discord");
    await view.findByText("welcome");
    expect(
      view.queryByRole("radio", { name: "With external members" }),
    ).toBeNull();
    expect(view.queryByText("Tick new conversations automatically")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: /Refresh/ }));
    await waitFor(() => expect(callsTo("list_bot_channels")).toHaveLength(2));
    expect(callsTo("list_bot_channels")[1]?.input.arguments).toEqual({});
  });

  test("shows nothing when the worker offers no picker", async () => {
    state.actions = ["send_message"];
    const view = renderPanel("gchat");
    await waitFor(() =>
      expect(state.calls.some((c) => c.name === "CHANNELS_ACTION_LIST")).toBe(
        true,
      ),
    );
    await waitFor(() =>
      expect(view.queryByText("What this connection ingests")).toBeNull(),
    );
    expect(callsTo("list_account_spaces")).toHaveLength(0);
  });

  test("says so when the answer isn't understood", async () => {
    state.answers = { list_account_spaces: { unexpected: true } };
    const view = renderPanel("gchat");
    await view.findByText("The channel's answer wasn't understood.");
  });

  test("an empty picker says why", async () => {
    state.answers = { list_account_spaces: { spaces: [] } };
    const view = renderPanel("gchat");
    await view.findByText(/Nothing to pick yet/);
  });

  test("auto-tick replaces the setting and shows what it became", async () => {
    const view = renderPanel("gchat");
    await view.findByText("Client group");
    fireEvent.click(view.getByText("Tick new conversations automatically"));
    fireEvent.click(await view.findByRole("checkbox", { name: "Spaces" }));
    fireEvent.click(view.getByRole("button", { name: "Apply" }));
    await view.findByText("Ticked automatically now: Spaces");
    expect(callsTo("set_auto_tick")[0]?.input.arguments).toEqual({
      types: ["SPACE"],
    });
  });
});
