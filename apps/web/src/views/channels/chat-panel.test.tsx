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
import * as realRouter from "@tanstack/react-router";
import { en } from "@/i18n/en/index.ts";
import * as realMembers from "@/hooks/use-members.ts";
import * as realStudioTools from "@/lib/studio-tools";
import * as realSdk from "@/sdk";
import type { Connection } from "./connection-dialogs.tsx";

interface Call {
  name: string;
  input: Record<string, unknown>;
}

/** What an action answers; an Error is thrown. */
type Answer = (args: Record<string, unknown>) => unknown;

const state = {
  calls: [] as Call[],
  setup: {} as Record<string, unknown>,
  actions: {} as Record<string, Answer>,
  search: {} as Record<string, unknown>,
};

const restore = {
  members: { ...realMembers },
  router: { ...realRouter },
  studioTools: { ...realStudioTools },
  sdk: { ...realSdk },
};
afterAll(() => {
  mock.module("@/hooks/use-members.ts", () => restore.members);
  mock.module("@tanstack/react-router", () => restore.router);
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
mock.module("@tanstack/react-router", () => ({
  ...restore.router,
  useSearch: () => state.search,
}));
mock.module("@/lib/studio-tools", () => ({
  ...restore.studioTools,
  useStudioTools: () => ({
    call: async (name: string, input: Call["input"]) => {
      state.calls.push({ name, input });
      if (input.tool === "setup_status") return { result: state.setup };
      const answer = state.actions[String(input.tool)]?.(
        input.arguments as Record<string, unknown>,
      );
      if (answer instanceof Error) throw answer;
      return { result: answer ?? {} };
    },
  }),
}));
mock.module("@/sdk", () => ({
  ...restore.sdk,
  useProjectContext: () => ({
    org: { id: "org_example", slug: "example", name: "Example" },
  }),
}));

const { ChatPanel, saveSettingsInput } = await import("./chat-panel.tsx");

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
  const BOT_ID = "0123456789abcdef";
  const NEW = {
    bot_saved: false,
    bot_id: null,
    rooms: [],
    connected_by: null,
    signed_in: false,
    reader_connected: false,
    reader_connected_by: null,
  };
  const CONNECTED = {
    ...NEW,
    bot_saved: true,
    bot_id: BOT_ID,
    rooms: [{ id: "room-a", title: "Example room" }],
    connected_by: "user_example",
    reader_connected: true,
    reader_connected_by: "user_example",
  };

  beforeEach(() => {
    state.calls = [];
    state.setup = NEW;
    state.actions = {};
    state.search = {};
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

  const argumentsOf = (tool: string) =>
    state.calls
      .filter((c) => c.input.tool === tool)
      .map((c) => c.input.arguments);

  test("a new channel has one button, to deco.chat in this tab", async () => {
    state.actions.sign_in = () => ({ authorize_url: "#deco-chat-sign-in" });
    const view = open();
    const button = await waitFor(() =>
      view.getByRole("button", { name: en["channels.chat.signIn"] }),
    );
    expect(view.getAllByRole("button")).toHaveLength(1);
    expect(view.queryByRole("textbox")).toBeNull();
    expect(view.queryByText(en["channels.chat.repliesTitle"])).toBeNull();
    const keepsLogin = en["channels.chat.signInDescription"];
    expect(view.getByText(keepsLogin)).toBeInTheDocument();
    fireEvent.click(button);
    await waitFor(() =>
      expect(window.location.hash).toBe("#deco-chat-sign-in"),
    );
    window.location.hash = "";
  });

  test("a sign-in that gave no login says why, and can be tried again", async () => {
    for (const [sign_in, text] of [
      ["refused", en["channels.chat.signInRefused"]],
      ["failed", en["channels.chat.signInFailed"]],
    ] as const) {
      state.search = { sign_in };
      const view = open();
      await waitFor(() =>
        expect(view.getByRole("alert")).toHaveTextContent(text),
      );
      expect(
        view.getByRole("button", { name: en["channels.chat.signIn"] }),
      ).toBeEnabled();
      view.unmount();
    }
  });

  test("signed in: a room is found by its name and a click puts the bot there", async () => {
    state.setup = { ...CONNECTED, signed_in: true };
    state.actions.list_rooms = () => ({
      rooms: [
        { id: "room-a", title: "Example room" },
        { id: "room-b", title: "Operações" },
      ],
    });
    state.actions.add_to_room = () => {
      state.setup = CONNECTED;
      return {
        ok: true,
        room: { id: "room-b", title: "Operações" },
        bot_name: "example-bot",
      };
    };
    const view = open();
    // The one the bot is in says so.
    await waitFor(() =>
      expect(
        view.getByRole("button", {
          name: new RegExp(en["channels.chat.alreadyHere"]),
        }),
      ).toHaveTextContent("Example room"),
    );
    const title = en["channels.chat.pickTitle"].replace(
      "{name}",
      "Example bot",
    );
    expect(view.getByText(title)).toBeInTheDocument();
    const search = view.getByPlaceholderText(en["channels.chat.searchRooms"]);
    type(search, "nothing like it");
    expect(
      view.getByText(
        en["channels.chat.noRoomMatches"].replace("{query}", "nothing like it"),
      ),
    ).toBeInTheDocument();
    type(search, "operacoes");
    expect(view.queryByText(en["channels.chat.alreadyHere"])).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Operações" }));
    await waitFor(() =>
      expect(argumentsOf("add_to_room")).toEqual([{ room: "room-b" }]),
    );
    // The sign-in ended with it.
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: en["channels.chat.addRoom"] }),
      ).toBeInTheDocument(),
    );
    expect(
      view.queryByPlaceholderText(en["channels.chat.searchRooms"]),
    ).toBeNull();
  });

  test("a room that didn't take the bot says why, and another can be picked", async () => {
    state.setup = { ...NEW, signed_in: true };
    state.actions.list_rooms = () => ({
      rooms: [{ id: "room-a", title: "Example room" }],
    });
    state.actions.add_to_room = () => new Error("at most 10 bots in a room");
    const view = open();
    const row = () => view.getByRole("button", { name: "Example room" });
    await waitFor(() => expect(row()).toBeEnabled());
    fireEvent.click(row());
    await waitFor(() =>
      expect(view.getByRole("alert")).toHaveTextContent(
        "at most 10 bots in a room",
      ),
    );
    await waitFor(() => expect(row()).toBeEnabled());
  });

  test("a sign-in that ended before the pick: why, and the way to sign in again", async () => {
    const signIn = { name: en["channels.chat.signIn"] };
    state.setup = { ...NEW, signed_in: true };
    state.actions.list_rooms = () => ({
      rooms: [{ id: "room-a", title: "Example room" }],
    });
    state.actions.add_to_room = () => {
      state.setup = NEW;
      return new Error("the sign-in ended");
    };
    const view = open();
    fireEvent.click(
      await waitFor(() => view.getByRole("button", { name: "Example room" })),
    );
    await waitFor(() => expect(view.getByRole("button", signIn)).toBeEnabled());
    expect(view.getByRole("alert")).toHaveTextContent("the sign-in ended");
    view.unmount();

    // Or before the list.
    state.setup = { ...NEW, signed_in: true };
    state.actions.list_rooms = () => new Error("the sign-in ended");
    const later = open();
    await waitFor(() =>
      expect(later.getByRole("alert")).toHaveTextContent("the sign-in ended"),
    );
    expect(later.getByRole("button", signIn)).toBeEnabled();
  });

  test("no room to pick: what to do, then look again", async () => {
    state.setup = { ...NEW, signed_in: true };
    state.actions.list_rooms = () => ({ rooms: [] });
    const view = open();
    await waitFor(() =>
      expect(
        view.getByText(en["channels.chat.noRoomToPick"]),
      ).toBeInTheDocument(),
    );
    state.actions.list_rooms = () => ({
      rooms: [{ id: "room-a", title: "Example room" }],
    });
    fireEvent.click(
      view.getByRole("button", { name: en["channels.chat.checkAgain"] }),
    );
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: "Example room" }),
      ).toBeInTheDocument(),
    );
  });

  test("connected: the rooms, who connected it, and no id anywhere", async () => {
    state.setup = CONNECTED;
    state.actions.disconnect_reader = () => {
      state.setup = { ...CONNECTED, reader_connected: false };
      return { disconnected: true };
    };
    const view = open();
    await waitFor(() =>
      expect(view.getByText("Example room")).toBeInTheDocument(),
    );
    expect(view.getByText("Example User")).toBeInTheDocument();
    expect(view.container).toHaveTextContent(
      en["channels.chat.loginOf"].replace("{name}", "Example User"),
    );
    expect(view.container).not.toHaveTextContent(
      /0123456789abcdef|room-a|bot-example|reader|token|secret/i,
    );

    const keepsLogin = en["channels.chat.signInDescription"];
    expect(view.queryByText(keepsLogin)).toBeNull();
    const disconnect = en["channels.chat.disconnect"];
    fireEvent.click(view.getByRole("button", { name: disconnect }));
    fireEvent.click(
      await waitFor(() =>
        within(within(document.body).getByRole("alertdialog")).getByRole(
          "button",
          { name: disconnect },
        ),
      ),
    );
    await waitFor(() =>
      expect(view.getByText(en["channels.chat.noLogin"])).toBeInTheDocument(),
    );
    // Studio keeps the login of whoever adds the bot next.
    expect(view.getByText(keepsLogin)).toBeInTheDocument();
    expect(argumentsOf("disconnect_reader")).toEqual([{ confirm: true }]);
  });

  test("a bot of before: its page opens without names or rooms", async () => {
    // As an API of before this page answers: no rooms, no one's name.
    state.setup = { bot_saved: true, reader_connected: true };
    const view = open();
    await waitFor(() =>
      expect(view.getByText(en["channels.chat.noRooms"])).toBeInTheDocument(),
    );
    expect(view.queryByText(en["channels.chat.connectedBy"])).toBeNull();
    expect(view.container).toHaveTextContent(en["channels.chat.someLogin"]);
    expect(view.queryByText(en["channels.chat.signInDescription"])).toBeNull();
    view.unmount();

    state.setup = { ...CONNECTED, rooms: [{ id: "room-a", title: null }] };
    const unnamed = open();
    await waitFor(() =>
      expect(
        unnamed.getByText(en["channels.chat.unnamedRoom"]),
      ).toBeInTheDocument(),
    );
  });

  test("the reply settings start off, and save what is switched on", async () => {
    state.setup = {
      ...CONNECTED,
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

  test("the allowlist's mode can be the line's author, checked with the login", async () => {
    state.setup = {
      ...CONNECTED,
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
      ...CONNECTED,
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
    // With no login, author mode can't check anyone.
    expect(
      view.getByText(en["channels.chat.allowlistNoLogin"]),
    ).toBeInTheDocument();
  });
});
