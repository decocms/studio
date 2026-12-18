import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { en } from "@/i18n/en/index.ts";
import * as realMembers from "@/hooks/use-members.ts";
import * as realStudioTools from "@/lib/studio-tools";
import * as realSdk from "@/sdk";
import type { Connection } from "./connection-dialogs.tsx";

interface Call {
  name: string;
  input: Record<string, unknown>;
}

const SECRET = "s".repeat(43);

const state = {
  calls: [] as Call[],
  setup: {} as Record<string, unknown>,
};

const restore = {
  members: { ...realMembers },
  studioTools: { ...realStudioTools },
  sdk: { ...realSdk },
};
afterAll(() => {
  mock.module("@/hooks/use-members.ts", () => restore.members);
  mock.module("@/lib/studio-tools", () => restore.studioTools);
  mock.module("@/sdk", () => restore.sdk);
});

mock.module("@/hooks/use-members.ts", () => ({
  ...restore.members,
  useMembersQuery: () => ({
    data: {
      data: {
        members: [{ userId: "user_example", user: { name: "Example User" } }],
      },
    },
  }),
}));
mock.module("@/lib/studio-tools", () => ({
  ...restore.studioTools,
  useStudioTools: () => ({
    call: async (name: string, input: Call["input"]) => {
      state.calls.push({ name, input });
      if (name === "CHANNELS_ACTION_CALL" && input.tool === "setup_status") {
        return { result: state.setup };
      }
      if (name === "CHANNELS_ACTION_CALL" && input.tool === "save_bot") {
        return { result: { saved: true } };
      }
      return { result: {} };
    },
  }),
}));
mock.module("@/sdk", () => ({
  ...restore.sdk,
  useProjectContext: () => ({
    org: { id: "org_example", slug: "example", name: "Example" },
  }),
}));

const { ChatPanel, saveBotInput } = await import("./chat-panel.tsx");

const connection: Connection = {
  id: "conn_chat",
  source: "chat",
  external_id: "bot-example",
  name: "Example bot",
  kind: "bot",
  created_by: null,
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
  last_event_at: null,
  virtual: false,
  credential: "org-integration",
};

const WEBHOOK =
  "https://studio.example.com/api/_channels/native/chat/conn_chat/webhook";

describe("saveBotInput", () => {
  const fields = {
    botId: " 0123456789abcdef ",
    token: " bot-token-example ",
    signingSecret: ` ${SECRET} `,
  };

  test("sends the bot's id, token and secret, trimmed", () => {
    expect(saveBotInput(fields)).toEqual({
      bot_id: "0123456789abcdef",
      token: "bot-token-example",
      signing_secret: SECRET,
    });
  });

  test("waits for a bot id, a token and a 32-character secret", () => {
    expect(saveBotInput({ ...fields, botId: "not-a-bot" })).toBeNull();
    expect(saveBotInput({ ...fields, token: "short" })).toBeNull();
    expect(
      saveBotInput({ ...fields, signingSecret: "x".repeat(31) }),
    ).toBeNull();
  });
});

describe("ChatPanel", () => {
  beforeEach(() => {
    state.calls = [];
    state.setup = {
      webhook_url: WEBHOOK,
      bot_saved: false,
      bot_id: null,
      reader_connected: false,
      reader_connected_by: null,
      reader_connected_at: null,
    };
  });

  const open = () =>
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <ChatPanel connection={connection} />
      </QueryClientProvider>,
    );

  /** Types into a controlled field (see connection-dialogs.test.tsx). */
  const type = (element: HTMLElement, value: string) => {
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

  test("a new bot: the webhook URL, the status and the form", async () => {
    const view = open();
    await waitFor(() => expect(view.getByText(WEBHOOK)).toBeInTheDocument());
    expect(view.getByText(en["channels.chat.botNotSaved"])).toBeInTheDocument();
    expect(view.getByText(en["channels.chat.readerNone"])).toBeInTheDocument();
    expect(view.getByLabelText(en["channels.chat.botToken"])).toHaveAttribute(
      "type",
      "password",
    );
    expect(
      view.getByLabelText(en["channels.chat.signingSecret"]),
    ).toHaveAttribute("type", "password");
    expect(
      view.getByRole("button", { name: en["channels.chat.saveBot"] }),
    ).toBeDisabled();
  });

  test("saves the bot and clears the secrets from the form", async () => {
    const view = open();
    await waitFor(() => expect(view.getByText(WEBHOOK)).toBeInTheDocument());
    type(view.getByLabelText(en["channels.chat.botId"]), "0123456789abcdef");
    type(
      view.getByLabelText(en["channels.chat.botToken"]),
      "bot-token-example",
    );
    type(view.getByLabelText(en["channels.chat.signingSecret"]), SECRET);
    fireEvent.click(
      view.getByRole("button", { name: en["channels.chat.saveBot"] }),
    );
    await waitFor(() =>
      expect(
        state.calls.find((c) => c.input.tool === "save_bot")?.input,
      ).toEqual({
        connection_id: "conn_chat",
        tool: "save_bot",
        arguments: {
          bot_id: "0123456789abcdef",
          token: "bot-token-example",
          signing_secret: SECRET,
        },
      }),
    );
    await waitFor(() =>
      expect(view.getByLabelText(en["channels.chat.botToken"])).toHaveValue(""),
    );
    expect(view.getByLabelText(en["channels.chat.signingSecret"])).toHaveValue(
      "",
    );
  });

  test("a saved bot and a connected reader: who connected it, and disconnect", async () => {
    state.setup = {
      ...state.setup,
      bot_saved: true,
      bot_id: "0123456789abcdef",
      reader_connected: true,
      reader_connected_by: "user_example",
      reader_connected_at: null,
    };
    const view = open();
    await waitFor(() =>
      expect(
        view.getByText(
          en["channels.chat.botSaved"].replace("{id}", "0123456789abcdef"),
        ),
      ).toBeInTheDocument(),
    );
    expect(
      view.getByText(
        en["channels.chat.readerConnectedByName"].replace(
          "{name}",
          "Example User",
        ),
      ),
    ).toBeInTheDocument();
    // The form is a rotation now, folded away.
    expect(view.queryByLabelText(en["channels.chat.botToken"])).toBeNull();
    expect(
      view.getByRole("button", { name: en["channels.chat.disconnectReader"] }),
    ).toBeInTheDocument();
  });
});
