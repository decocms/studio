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
      if (name === "CHANNELS_ACTION_CALL" && input.tool === "save_settings") {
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

const { ChatPanel, saveBotInput, saveSettingsInput } = await import(
  "./chat-panel.tsx"
);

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
  webhook_verified_at: null,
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

describe("saveSettingsInput", () => {
  const off = {
    welcomeOn: false,
    welcome: "",
    allowlistOn: false,
    domains: "",
    allowlistMode: "room" as const,
  };

  test("off sends null for each", () => {
    expect(saveSettingsInput(off)).toEqual({
      welcome_message: null,
      allowed_email_domains: null,
    });
    // What was typed before switching off isn't sent.
    expect(
      saveSettingsInput({ ...off, welcome: "Hi", domains: "example.com" }),
    ).toEqual({ welcome_message: null, allowed_email_domains: null });
  });

  test("on sends the welcome trimmed and the domains normalized, once each", () => {
    expect(
      saveSettingsInput({
        welcomeOn: true,
        welcome: "  Hi, room!  ",
        allowlistOn: true,
        domains: "Example.com, @example.org\nexample.com",
        allowlistMode: "room",
      }),
    ).toEqual({
      welcome_message: "Hi, room!",
      allowed_email_domains: ["example.com", "example.org"],
      allowlist_mode: "room",
    });
    expect(
      saveSettingsInput({
        ...off,
        allowlistOn: true,
        domains: "example.com",
        allowlistMode: "author",
      }),
    ).toMatchObject({ allowlist_mode: "author" });
  });

  test("waits for a welcome to say and for domains that are domains", () => {
    expect(saveSettingsInput({ ...off, welcomeOn: true })).toBeNull();
    expect(saveSettingsInput({ ...off, allowlistOn: true })).toBeNull();
    expect(
      saveSettingsInput({
        ...off,
        allowlistOn: true,
        domains: "not_a domain!",
      }),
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

  test("no reply settings before the bot is saved", async () => {
    const view = open();
    await waitFor(() => expect(view.getByText(WEBHOOK)).toBeInTheDocument());
    expect(view.queryByText(en["channels.chat.repliesTitle"])).toBeNull();
  });

  test("the reply settings start off, and save what is switched on", async () => {
    state.setup = {
      ...state.setup,
      bot_saved: true,
      bot_id: "0123456789abcdef",
      reader_connected: true,
      welcome_message: null,
      allowed_email_domains: null,
    };
    const view = open();
    const welcome = await waitFor(() =>
      view.getByRole("switch", { name: en["channels.chat.welcomeTitle"] }),
    );
    const allowlist = view.getByRole("switch", {
      name: en["channels.chat.allowlistTitle"],
    });
    expect(welcome).toHaveAttribute("aria-checked", "false");
    expect(allowlist).toHaveAttribute("aria-checked", "false");
    const save = view.getByRole("button", {
      name: en["channels.chat.saveSettings"],
    });
    // Nothing changed yet.
    expect(save).toBeDisabled();

    fireEvent.click(welcome);
    type(
      view.getByRole("textbox", { name: en["channels.chat.welcomeTitle"] }),
      "Hi, room!",
    );
    fireEvent.click(allowlist);
    // The whole room is checked unless the author is picked.
    expect(
      view.getByRole("radio", { name: en["channels.chat.allowlistModeRoom"] }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      view.getByText(en["channels.chat.allowlistRoomHint"]),
    ).toBeInTheDocument();
    type(
      view.getByRole("textbox", { name: en["channels.chat.allowlistTitle"] }),
      "example.com",
    );
    fireEvent.click(save);
    await waitFor(() =>
      expect(
        state.calls.find((c) => c.input.tool === "save_settings")?.input,
      ).toEqual({
        connection_id: "conn_chat",
        tool: "save_settings",
        arguments: {
          welcome_message: "Hi, room!",
          allowed_email_domains: ["example.com"],
          allowlist_mode: "room",
        },
      }),
    );
  });

  test("the allowlist's mode can be the line's author, which needs a reader", async () => {
    state.setup = {
      ...state.setup,
      bot_saved: true,
      bot_id: "0123456789abcdef",
      reader_connected: true,
      allowed_email_domains: ["example.com"],
      allowlist_mode: "room",
    };
    const view = open();
    const author = await waitFor(() =>
      view.getByRole("radio", {
        name: en["channels.chat.allowlistModeAuthor"],
      }),
    );
    expect(author).toHaveAttribute("aria-checked", "false");
    fireEvent.click(author);
    expect(author).toHaveAttribute("aria-checked", "true");
    expect(
      view.getByText(en["channels.chat.allowlistHint"]),
    ).toBeInTheDocument();
    fireEvent.click(
      view.getByRole("button", { name: en["channels.chat.saveSettings"] }),
    );
    await waitFor(() =>
      expect(
        state.calls.find((c) => c.input.tool === "save_settings")?.input
          .arguments,
      ).toEqual({
        welcome_message: null,
        allowed_email_domains: ["example.com"],
        allowlist_mode: "author",
      }),
    );
  });

  test("saved settings show switched on, with what was saved", async () => {
    state.setup = {
      ...state.setup,
      bot_saved: true,
      bot_id: "0123456789abcdef",
      reader_connected: false,
      welcome_message: "Hi, room!",
      allowed_email_domains: ["example.com", "example.org"],
      allowlist_mode: "author",
    };
    const view = open();
    const welcome = await waitFor(() =>
      view.getByRole("switch", { name: en["channels.chat.welcomeTitle"] }),
    );
    expect(welcome).toHaveAttribute("aria-checked", "true");
    expect(
      view.getByRole("textbox", { name: en["channels.chat.welcomeTitle"] }),
    ).toHaveValue("Hi, room!");
    expect(
      view.getByRole("textbox", { name: en["channels.chat.allowlistTitle"] }),
    ).toHaveValue("example.com, example.org");
    expect(
      view.getByRole("radio", {
        name: en["channels.chat.allowlistModeAuthor"],
      }),
    ).toHaveAttribute("aria-checked", "true");
    // With no reader, author mode can't check anyone.
    expect(
      view.getByText(en["channels.chat.allowlistNoReader"]),
    ).toBeInTheDocument();
  });
});
