import { describe, expect, test } from "bun:test";
import { InvalidInputError } from "@/core/invalid-input-error";
import { CHANNEL_WORKER_SOURCES } from "@/settings";
import { isNativeSource, NATIVE_SOURCES } from "@/storage/channels";
import {
  actionOf,
  bindAction,
  boundResult,
  conversationArgs,
  conversationsNamed,
  inventory,
  listedActions,
  outboxLookup,
  ownerOnly,
  personalAccount,
  picksLookup,
  shareSendResult,
} from "./action-binding";

const ACCOUNT = "account-1";
/** What Studio adds to whatsapp send_message's description. */
const SEND_IMAGE_NOTE =
  "Through Studio, send a JPEG, PNG or WebP image by its path in the organization's home folder as 'image_path'; 'image' in base64 isn't taken.";

describe("the inventory", () => {
  test("covers exactly the sources Studio reads a worker for, and its native ones", () => {
    const sources = new Set(inventory().map(({ source }) => source));
    expect([...sources].sort()).toEqual(
      [...CHANNEL_WORKER_SOURCES, ...NATIVE_SOURCES].sort(),
    );
  });

  test("a native tool names no account: its provider is handed the connection", () => {
    const native = inventory().filter(({ source }) => isNativeSource(source));
    expect(native.length).toBeGreaterThan(0);
    for (const { source, tool, decision } of native) {
      expect(typeof decision, `${source}.${tool}`).toBe("object");
      if (typeof decision === "object") {
        expect(decision.account, `${source}.${tool}`).toBeUndefined();
      }
    }
  });

  test("every open worker tool names the account, or a queued message checked against it", () => {
    for (const { source, tool, decision } of inventory()) {
      // A native provider acts with the connection's own credential.
      if (typeof decision === "string" || isNativeSource(source)) continue;
      expect(
        Boolean(decision.account) || Boolean(decision.outbox),
        `${source}.${tool}`,
      ).toBe(true);
      // A caller can't set what Studio fills.
      expect(decision.args, `${source}.${tool}`).not.toContain(
        decision.account,
      );
    }
  });

  test("a tool that spans accounts or creates one is closed, with the reason", () => {
    expect(() => actionOf("whatsapp", "start_pairing")).toThrow(
      "creates or claims an account",
    );
    expect(() => actionOf("discord", "connect_bot")).toThrow("closed");
    expect(() => actionOf("slack", "create_token")).toThrow("whole worker");
    expect(() => actionOf("gchat", "list_accounts")).toThrow(
      "every account's data",
    );
    expect(() => actionOf("slack", "cancel_message")).toThrow("closed");
    expect(() => actionOf("grain", "get_transcript")).toThrow("closed");
  });

  test("a tool nobody listed doesn't run: views, new tools, unknown sources", () => {
    const unlisted: [string, string][] = [
      ["whatsapp", "open_whatsapp"],
      ["whatsapp", "send_message_later"],
      ["whatsapp", "constructor"],
      ["telegram", "send_message"],
      ["constructor", "send_message"],
    ];
    for (const [source, tool] of unlisted) {
      expect(() => actionOf(source, tool)).toThrow("isn't an action");
    }
  });

  test("sending needs channels:send, setup channels:manage", () => {
    for (const tool of ["send_message", "list_outbox", "cancel_message"]) {
      expect(actionOf("whatsapp", tool).scope).toBe("channels:send");
    }
    expect(actionOf("discord", "update_message").scope).toBe("channels:send");
    expect(actionOf("whatsapp", "set_profile").scope).toBe("channels:manage");
  });

  test("a bot number's founder funnel is a setup-scope read of the connection's own number", () => {
    expect(actionOf("whatsapp", "get_bot_funnel").scope).toBe(
      "channels:manage",
    );
    expect(
      bindAction(
        "whatsapp",
        "get_bot_funnel",
        { account: "other", include_team: true, _viewer: "x@example.com" },
        ACCOUNT,
      ).arguments,
    ).toEqual({ account: ACCOUNT, include_team: true });
    expect(() =>
      bindAction("whatsapp", "get_bot_funnel", { days: 7 }, ACCOUNT),
    ).toThrow("doesn't take 'days' through Studio");
    expect(() =>
      bindAction("whatsapp", "get_bot_funnel", {}, ACCOUNT, { share: true }),
    ).toThrow("can only send into a conversation it reads");
  });
});

describe("bindAction", () => {
  test("fills the account from the connection, whatever the caller sent", () => {
    const forged: [string, string, Record<string, unknown>, string][] = [
      ["whatsapp", "set_profile", { account: "other", name: "n" }, "account"],
      ["whatsapp", "list_outbox", { account: "other" }, "account"],
      ["discord", "set_bot_settings", { id: "other", paused: true }, "id"],
      ["discord", "retry_bot", { bot: "other" }, "bot"],
      [
        "slack",
        "set_auto_tick",
        { installation: "o", types: [] },
        "installation",
      ],
      [
        "gchat",
        "set_products",
        { account: "o", products: ["chat"] },
        "account",
      ],
      [
        "teams",
        "disconnect_account",
        { account: "o", confirm: "x" },
        "account",
      ],
    ];
    for (const [source, tool, args, field] of forged) {
      const bound = bindAction(source, tool, args, ACCOUNT);
      expect(bound.arguments[field], `${source}.${tool}`).toBe(ACCOUNT);
    }
    // Also when the caller left it out.
    expect(
      bindAction("whatsapp", "restart_number", {}, ACCOUNT).arguments,
    ).toEqual({ account: ACCOUNT });
  });

  test("a send goes out as the connection's account, to the conversation named", () => {
    expect(
      bindAction(
        "whatsapp",
        "send_message",
        { group_jid: "g1@g.us", text: "hi", reply_to: "m1", bot: "other" },
        ACCOUNT,
      ),
    ).toMatchObject({
      conversationId: "g1@g.us",
      messageId: "m1",
      outboxId: null,
      arguments: {
        group_jid: "g1@g.us",
        text: "hi",
        reply_to: "m1",
        bot: ACCOUNT,
      },
    });
    expect(
      bindAction(
        "slack",
        "send_message",
        { conversation_id: "C1", text: "hi", thread: "C1/1.2" },
        ACCOUNT,
      ),
    ).toMatchObject({
      conversationId: "C1",
      messageId: "C1/1.2",
      arguments: {
        conversation_id: "C1",
        text: "hi",
        thread: "C1/1.2",
        installation: ACCOUNT,
      },
    });
  });

  test("drops the fields only Studio or the worker's gate writes", () => {
    expect(
      bindAction(
        "discord",
        "send_message",
        {
          channel_id: "c1",
          text: "hi",
          _viewer: "someone@example.com",
          _org: "o",
          _member: {},
          _sender: "admin token",
          _scope: "admin",
        },
        ACCOUNT,
      ).arguments,
    ).toEqual({ channel_id: "c1", text: "hi", bot: ACCOUNT });
  });

  test("refuses an argument outside the tool's list", () => {
    const outside: [string, string, Record<string, unknown>][] = [
      // A DM names no conversation Studio holds.
      [
        "discord",
        "send_message",
        { channel_id: "c1", text: "x", user_id: "u" },
      ],
      // Rewrites every other bot's settings.
      ["discord", "set_bot_settings", { default_for_dm: true }],
      // Names a message no bot is asked for.
      ["discord", "update_message", { message_id: "1", text: "x" }],
      ["whatsapp", "set_profile", { name: "n", owner_email: "a@example.com" }],
    ];
    for (const [source, tool, args] of outside) {
      expect(() => bindAction(source, tool, args, ACCOUNT)).toThrow(
        "through Studio: only",
      );
    }
  });

  test("refuses a missing or non-text conversation and reply", () => {
    expect(() =>
      bindAction("whatsapp", "send_message", { text: "hi" }, ACCOUNT),
    ).toThrow("'group_jid' must name the conversation");
    expect(() =>
      bindAction(
        "discord",
        "send_message",
        { channel_id: ["c1"], text: "x" },
        ACCOUNT,
      ),
    ).toThrow("'channel_id' must name the conversation");
    expect(() =>
      bindAction(
        "slack",
        "send_message",
        { conversation_id: "C1", text: "x", thread: 12 },
        ACCOUNT,
      ),
    ).toThrow("'thread' must be a message id");
  });

  test("refuses a WhatsApp chat the worker would send through another number", () => {
    const direct = { group_jid: "5500000000000@s.whatsapp.net", text: "hi" };
    for (const kind of [undefined, null, "bot", "indexer"]) {
      expect(() =>
        bindAction("whatsapp", "send_message", direct, ACCOUNT, { kind }),
      ).toThrow("doesn't reach");
    }
    expect(() =>
      bindAction(
        "whatsapp",
        "bot_say",
        { chat: direct.group_jid, text: "hi" },
        ACCOUNT,
        { kind: "cloud" },
      ),
    ).toThrow("doesn't reach");
  });

  test("runs a founder's DM tools only in a Cloud API number's DM, as that number", () => {
    const dm = "5500000000000@s.whatsapp.net";
    const cases = [
      ["invite", { phone: "+55 21 99999-9999" }],
      [
        "daily_ready",
        { image_url: "https://i", preview_url: "https://p", summary: "s" },
      ],
      ["daily_mute", { muted: true }],
      ["preview_link", { preview_url: "https://p" }],
    ] as const;
    for (const [tool, args] of cases) {
      expect(
        bindAction("whatsapp", tool, { chat: dm, ...args }, ACCOUNT, {
          share: true,
          kind: "cloud",
        }),
      ).toMatchObject({
        conversationId: dm,
        // No organization: the key's DM is the whole scope.
        arguments: { chat: dm, ...args, bot: ACCOUNT },
      });
      // A member of the number's own organization doesn't run them.
      expect(() =>
        bindAction("whatsapp", tool, { chat: dm, ...args }, ACCOUNT, {
          kind: "cloud",
        }),
      ).toThrow("runs only from a channel added in the organization");
      // Never a group, nor a DM on a number that isn't a Cloud API one.
      expect(() =>
        bindAction("whatsapp", tool, { chat: "g@g.us", ...args }, ACCOUNT, {
          share: true,
          kind: "cloud",
        }),
      ).toThrow("doesn't reach");
      for (const kind of [null, "bot", "indexer"]) {
        expect(() =>
          bindAction("whatsapp", tool, { chat: dm, ...args }, ACCOUNT, {
            share: true,
            kind,
          }),
        ).toThrow("doesn't reach");
      }
      // Who is invited or acts is the worker's to say, never the caller's.
      expect(() =>
        bindAction(
          "whatsapp",
          tool,
          { chat: dm, ...args, inviter: "5511" },
          ACCOUNT,
          { share: true, kind: "cloud" },
        ),
      ).toThrow("can't set 'inviter'");
      // Nor which organization asks: a caller's `_org` never reaches the worker.
      expect(() =>
        bindAction(
          "whatsapp",
          tool,
          { chat: dm, ...args, _org: "another-org" },
          ACCOUNT,
          { share: true, kind: "cloud" },
        ),
      ).toThrow("can't set '_org'");
    }
  });

  test("sends to a Cloud API number's customer chat on that number's connection", () => {
    for (const share of [false, true]) {
      expect(
        bindAction(
          "whatsapp",
          "send_message",
          { group_jid: "5500000000000@s.whatsapp.net", text: "hi" },
          ACCOUNT,
          { share, kind: "cloud" },
        ),
      ).toMatchObject({
        conversationId: "5500000000000@s.whatsapp.net",
        arguments: {
          group_jid: "5500000000000@s.whatsapp.net",
          text: "hi",
          bot: ACCOUNT,
        },
      });
    }
    for (const group_jid of ["lid@lid", "+55 11@s.whatsapp.net"]) {
      expect(() =>
        bindAction(
          "whatsapp",
          "send_message",
          { group_jid, text: "hi" },
          ACCOUNT,
          { kind: "cloud" },
        ),
      ).toThrow("doesn't reach");
    }
  });

  test("the bot says and reacts as the connection's account, in a group, on a message of it", () => {
    expect(
      bindAction(
        "whatsapp",
        "bot_say",
        { chat: "g1@g.us", text: "on it", bot: "other" },
        ACCOUNT,
      ),
    ).toMatchObject({
      spec: { scope: "channels:send" },
      conversationId: "g1@g.us",
      messageId: null,
      arguments: { chat: "g1@g.us", text: "on it", bot: ACCOUNT },
    });
    expect(
      bindAction(
        "whatsapp",
        "react_message",
        {
          chat: "g1@g.us",
          message_id: "m1",
          participant: "p@lid",
          emoji: "👍",
          bot: "other",
        },
        ACCOUNT,
      ),
    ).toMatchObject({
      spec: { scope: "channels:send" },
      conversationId: "g1@g.us",
      messageId: "m1",
      arguments: {
        chat: "g1@g.us",
        message_id: "m1",
        participant: "p@lid",
        emoji: "👍",
        bot: ACCOUNT,
      },
    });
    expect(() =>
      bindAction(
        "whatsapp",
        "react_message",
        { chat: "g1@g.us", emoji: "👍" },
        ACCOUNT,
      ),
    ).toThrow("'message_id' must be a message id");
    expect(() =>
      bindAction(
        "whatsapp",
        "bot_say",
        { chat: "5500000000000@s.whatsapp.net", text: "hi" },
        ACCOUNT,
      ),
    ).toThrow("doesn't reach");
    expect(() =>
      bindAction(
        "whatsapp",
        "bot_say",
        { chat: "g1@g.us", text: "hi", _org: "o", source: "x" },
        ACCOUNT,
      ),
    ).toThrow("doesn't take 'source'");
    expect(() => actionOf("whatsapp", "wait_for")).toThrow("is closed");
  });

  test("a queued message is named by a whole number, to be checked", () => {
    expect(
      bindAction("whatsapp", "cancel_message", { id: 7 }, ACCOUNT),
    ).toMatchObject({ outboxId: 7, arguments: { id: 7 } });
    expect(
      bindAction(
        "discord",
        "update_message",
        { outbox_id: 9, text: "new" },
        ACCOUNT,
      ),
    ).toMatchObject({ outboxId: 9 });
    for (const id of [undefined, "7", 1.5]) {
      expect(() =>
        bindAction("whatsapp", "cancel_message", { id }, ACCOUNT),
      ).toThrow("must be a queued message's id");
    }
  });

  describe("for a share key", () => {
    const share = { share: true };

    test("runs only what goes into one conversation, where Studio knows the send", () => {
      for (const tool of ["list_outbox", "cancel_message", "update_message"]) {
        expect(() =>
          bindAction("whatsapp", tool, { id: 1 }, ACCOUNT, share),
        ).toThrow("can only send into a conversation it reads");
      }
      expect(() =>
        bindAction(
          "whatsapp",
          "wait_for",
          { chat: "g1@g.us", kind: "permission_request", ref: "prq_1234" },
          ACCOUNT,
          share,
        ),
      ).toThrow("can only send into a conversation it reads");
      expect(() =>
        bindAction(
          "gchat",
          "send_message",
          { space: "s", text: "hi" },
          ACCOUNT,
          share,
        ),
      ).toThrow("can't send through gchat");
    });

    test("keeps only the conversation and the message, and sends as the connection's account", () => {
      expect(
        bindAction(
          "whatsapp",
          "send_message",
          {
            group_jid: "g1@g.us",
            text: "hello",
            image_path: "shots/a.png",
            reply_to: "m1",
          },
          ACCOUNT,
          share,
        ),
      ).toMatchObject({
        conversationId: "g1@g.us",
        messageId: "m1",
        filePath: "shots/a.png",
        arguments: {
          group_jid: "g1@g.us",
          text: "hello",
          reply_to: "m1",
          bot: ACCOUNT,
        },
      });
      expect(
        bindAction(
          "discord",
          "send_message",
          { channel_id: "c1", text: "hi" },
          ACCOUNT,
          share,
        ),
      ).toMatchObject({
        conversationId: "c1",
        messageId: null,
        arguments: { channel_id: "c1", text: "hi", bot: ACCOUNT },
      });
    });

    test("says and reacts with only the conversation, the message and what to say", () => {
      expect(
        bindAction(
          "whatsapp",
          "react_message",
          { chat: "g1@g.us", message_id: "m1", emoji: "👍" },
          ACCOUNT,
          share,
        ),
      ).toMatchObject({
        messageId: "m1",
        arguments: {
          chat: "g1@g.us",
          message_id: "m1",
          emoji: "👍",
          bot: ACCOUNT,
        },
      });
      expect(() =>
        bindAction(
          "whatsapp",
          "bot_say",
          { chat: "g1@g.us", text: "hi", bot: "other" },
          ACCOUNT,
          share,
        ),
      ).toThrow("can't set 'bot'");
    });

    test("passes on the idempotency key of a WhatsApp send, the one worker that takes it", () => {
      const args = { text: "hi", idempotency_key: "k-1" };
      expect(
        bindAction(
          "whatsapp",
          "send_message",
          { group_jid: "g1@g.us", ...args },
          ACCOUNT,
          share,
        ).arguments,
      ).toEqual({ group_jid: "g1@g.us", ...args, bot: ACCOUNT });
      expect(() =>
        bindAction(
          "discord",
          "send_message",
          { channel_id: "c1", ...args },
          ACCOUNT,
          share,
        ),
      ).toThrow("can't set 'idempotency_key'");
    });

    test("refuses the sending account, another target and fields only Studio writes", () => {
      const forged: [string, Record<string, unknown>][] = [
        ["whatsapp", { group_jid: "g1@g.us", text: "hi", bot: "other" }],
        ["whatsapp", { group_jid: "g1@g.us", text: "hi", source: "someone" }],
        ["whatsapp", { group_jid: "g1@g.us", text: "hi", _org: "o" }],
        ["whatsapp", { group_jid: "g1@g.us", text: "hi", channel_id: "c2" }],
        ["discord", { channel_id: "c1", text: "hi", user_id: "u1" }],
        ["discord", { channel_id: "c1", text: "hi", components: [] }],
        ["slack", { conversation_id: "C1", text: "hi", installation: "i2" }],
      ];
      for (const [source, args] of forged) {
        expect(() =>
          bindAction(source, "send_message", args, ACCOUNT, share),
        ).toThrow("can't set");
      }
    });
  });
});

describe("picks", () => {
  test("a WhatsApp selection names its jids, to check against the account's pickers", () => {
    const bound = bindAction(
      "whatsapp",
      "save_selection",
      {
        account: "other",
        groups: [
          { jid: "g1@g.us", selected: true },
          { jid: "g1@g.us", selected: true },
          { jid: "d1@s.whatsapp.net", selected: false },
        ],
        finish: true,
      },
      ACCOUNT,
    );
    expect(bound.picks).toEqual(["g1@g.us", "d1@s.whatsapp.net"]);
    expect(bound.arguments.account).toBe(ACCOUNT);
    const lookups = picksLookup("whatsapp", bound.spec, ACCOUNT);
    expect(lookups.map((l) => [l.tool, l.arguments])).toEqual([
      ["list_number_groups", { account: ACCOUNT }],
      ["list_number_directs", { account: ACCOUNT }],
    ]);
    expect(
      lookups[0]?.ids({ groups: [{ jid: "g1@g.us" }, { nope: 1 }] }),
    ).toEqual(["g1@g.us"]);
    // An answer it can't read lists nothing: every pick is refused.
    expect(lookups[1]?.ids(null)).toEqual([]);
  });

  test("refuses a selection that isn't a list of jids", () => {
    for (const groups of ["g1@g.us", [{ selected: true }], [{ jid: 1 }]]) {
      expect(() =>
        bindAction("whatsapp", "save_selection", { groups }, ACCOUNT),
      ).toThrow("must list items with a 'jid'");
    }
  });

  test("tools whose worker checks the ids itself carry no picks", () => {
    for (const [source, tool, args] of [
      ["gchat", "save_space_selection", { space_ids: ["spaces/1"] }],
      ["teams", "save_space_selection", { space_ids: ["chats/1"] }],
      ["slack", "save_conversation_selection", { conversation_ids: ["C1"] }],
      ["discord", "save_channel_selection", { channels: ["1"] }],
    ] as const) {
      expect(bindAction(source, tool, args, ACCOUNT).picks).toBeNull();
    }
  });
});

describe("outboxLookup", () => {
  test("asks the account's own queue for the one message", () => {
    const lookup = outboxLookup("whatsapp", ACCOUNT, 7);
    expect(lookup.arguments).toEqual({ account: ACCOUNT, id: 7, limit: 1 });
    expect(lookup.holds({ items: [{ id: 7, bot: ACCOUNT }] })).toBe(true);
    // A worker that ignored the account filter doesn't make it the account's.
    expect(lookup.holds({ items: [{ id: 7, bot: "other" }] })).toBe(false);
    expect(lookup.holds({ items: [{ id: 8, bot: ACCOUNT }] })).toBe(false);
    expect(lookup.holds({ items: [] })).toBe(false);
    expect(lookup.holds(null)).toBe(false);
  });

  test("refuses a source whose queue can't be asked for one message", () => {
    expect(() => outboxLookup("slack", ACCOUNT, 7)).toThrow("can't be checked");
    expect(() => outboxLookup("gchat", ACCOUNT, 7)).toThrow("can't be checked");
  });
});

describe("boundResult", () => {
  test("drops another account's rows from a list", () => {
    expect(
      boundResult(
        actionOf("whatsapp", "list_outbox"),
        {
          items: [
            { id: 1, bot: ACCOUNT, text: "mine" },
            { id: 2, bot: "other", text: "theirs" },
            { id: 3, text: "nobody's" },
          ],
          next_cursor: null,
        },
        ACCOUNT,
      ),
    ).toEqual({
      items: [{ id: 1, bot: ACCOUNT, text: "mine" }],
      next_cursor: null,
    });
    expect(
      boundResult(
        actionOf("slack", "list_outbox"),
        { messages: [{ id: 1, installation_id: "other" }] },
        ACCOUNT,
      ),
    ).toEqual({ messages: [] });
  });

  test("refuses a list it can't tell apart", () => {
    const spec = actionOf("discord", "list_outbox");
    for (const answer of [null, "done", [], { rows: [] }]) {
      expect(() => boundResult(spec, answer, ACCOUNT)).toThrow(
        "wasn't understood",
      );
    }
  });

  test("removes the fields that name other accounts, however deep", () => {
    expect(
      boundResult(
        actionOf("whatsapp", "list_number_groups"),
        {
          groups: [
            {
              jid: "g1@g.us",
              selected: true,
              others: [{ account: "other", owner: "someone@example.com" }],
            },
          ],
        },
        ACCOUNT,
      ),
    ).toEqual({ groups: [{ jid: "g1@g.us", selected: true }] });
    expect(
      boundResult(
        actionOf("discord", "list_bot_channels"),
        {
          guilds: [
            {
              id: "g",
              channels: [
                { id: "c", primary_bot: { id: "other" }, selected_by: "x" },
              ],
            },
          ],
        },
        ACCOUNT,
      ),
    ).toEqual({ guilds: [{ id: "g", channels: [{ id: "c" }] }] });
  });

  test("passes any other answer on as it came", () => {
    const answer = { ok: true };
    expect(
      boundResult(actionOf("whatsapp", "restart_number"), answer, ACCOUNT),
    ).toBe(answer);
  });
});

describe("listedActions", () => {
  test("lists only the tools Studio runs, without what a caller can't set", () => {
    expect(
      listedActions("whatsapp", [
        {
          name: "send_message",
          description: "Send a message",
          inputSchema: {
            type: "object",
            properties: {
              group_jid: { type: "string" },
              text: { type: "string" },
              bot: { type: "string" },
              _viewer: { type: "string" },
              _org: { type: "string" },
            },
            required: ["group_jid", "bot"],
          },
        },
        { name: "restart_number" },
        { name: "invite", description: "from a founder's DM channel only" },
        { name: "start_pairing", description: "closed: creates an account" },
        { name: "list_numbers", description: "closed: every account" },
        { name: "open_whatsapp", description: "a view" },
        { name: "brand_new_tool", description: "not inventoried" },
      ]),
    ).toEqual([
      {
        name: "send_message",
        description: `Send a message ${SEND_IMAGE_NOTE}`,
        scope: "channels:send",
        owner_only: false,
        input_schema: {
          type: "object",
          properties: {
            group_jid: { type: "string" },
            text: { type: "string" },
          },
          required: ["group_jid"],
        },
      },
      {
        name: "restart_number",
        description: null,
        scope: "channels:manage",
        owner_only: false,
        input_schema: null,
      },
    ]);
    expect(listedActions("grain", [{ name: "get_transcript" }])).toEqual([]);
    expect(listedActions("telegram", [{ name: "send_message" }])).toEqual([]);
  });

  test("for a share key, only what goes into one conversation, with what it may set", () => {
    const schema = (...keys: string[]) => ({
      type: "object",
      properties: Object.fromEntries(keys.map((k) => [k, { type: "string" }])),
      required: keys,
    });
    expect(
      listedActions(
        "whatsapp",
        [
          {
            name: "send_message",
            inputSchema: schema("group_jid", "text", "bot", "source"),
          },
          {
            name: "react_message",
            inputSchema: schema("chat", "bot", "message_id", "emoji"),
          },
          { name: "bot_say" },
          { name: "list_outbox" },
          { name: "wait_for" },
          { name: "restart_number" },
          { name: "invite", inputSchema: schema("chat", "bot", "phone") },
        ],
        { share: true, virtual: true },
      ).map((a) => [a.name, a.input_schema]),
    ).toEqual([
      ["send_message", schema("group_jid", "text")],
      ["react_message", schema("chat", "message_id", "emoji")],
      ["bot_say", null],
      ["invite", schema("chat", "phone")],
    ]);
    // A share key used directly says no organization: no founder's tool.
    expect(
      listedActions("whatsapp", [{ name: "invite" }, { name: "bot_say" }], {
        share: true,
      }).map((a) => a.name),
    ).toEqual(["bot_say"]);
  });
});

describe("owner-only actions", () => {
  /** Every tool flagged `personal`, as `source.tool`. */
  const flagged = () =>
    inventory()
      .filter(
        ({ decision }) =>
          typeof decision === "object" && decision.personal === true,
      )
      .map(({ source, tool }) => `${source}.${tool}`)
      .sort();

  test("are the ones that choose what a person's own account ingests", () => {
    expect(flagged()).toEqual([
      "gchat.save_label_selection",
      "gchat.save_space_selection",
      "gchat.set_auto_tick",
      "gchat.set_products",
      "teams.save_space_selection",
      "teams.set_auto_tick",
      "whatsapp.save_selection",
      "whatsapp.save_selection_draft",
    ]);
  });

  test("are all setup actions; the lists stay open to every manager", () => {
    for (const { source, tool, decision } of inventory()) {
      if (typeof decision !== "object" || !decision.personal) continue;
      expect(decision.scope, `${source}.${tool}`).toBe("channels:manage");
      expect(decision.share, `${source}.${tool}`).toBeUndefined();
    }
    for (const [source, tool] of [
      ["gchat", "list_account_spaces"],
      ["gchat", "list_account_labels"],
      ["teams", "list_account_spaces"],
      ["whatsapp", "list_number_groups"],
      ["whatsapp", "list_number_directs"],
      ["whatsapp", "get_selection_draft"],
    ] as const) {
      expect(ownerOnly(actionOf(source, tool), "indexer"), tool).toBe(false);
    }
  });

  test("bot and workspace sources have none", () => {
    expect(flagged().filter((t) => /^(slack|discord|grain)\./.test(t))).toEqual(
      [],
    );
  });

  test("a bot or business number isn't a person's own; any other kind, or none yet, is", () => {
    expect(personalAccount("bot")).toBe(false);
    expect(personalAccount("cloud")).toBe(false);
    expect(personalAccount("indexer")).toBe(true);
    expect(personalAccount(null)).toBe(true);
  });

  test("only on a person's own account", () => {
    const save = actionOf("whatsapp", "save_selection");
    expect(ownerOnly(save, "indexer")).toBe(true);
    expect(ownerOnly(save, null)).toBe(true);
    expect(ownerOnly(save, "bot")).toBe(false);
    expect(ownerOnly(save, "cloud")).toBe(false);
    expect(
      ownerOnly(actionOf("gchat", "save_space_selection"), "indexer"),
    ).toBe(true);
    expect(
      ownerOnly(actionOf("slack", "save_conversation_selection"), null),
    ).toBe(false);
  });

  test("are marked when listed, for the account's kind", () => {
    const tools = [
      { name: "list_account_spaces" },
      { name: "save_space_selection" },
      { name: "set_auto_tick" },
      { name: "disconnect_account" },
    ];
    const marked = (kind: string | null) =>
      listedActions("gchat", tools, { kind }).map((a) => [
        a.name,
        a.owner_only,
      ]);
    expect(marked("indexer")).toEqual([
      ["list_account_spaces", false],
      ["save_space_selection", true],
      ["set_auto_tick", true],
      ["disconnect_account", false],
    ]);
    expect(marked("bot").every(([, only]) => only === false)).toBe(true);
  });
});

describe("a file named by path", () => {
  test("whatsapp's send lists the image path in place of the image", () => {
    const [send] = listedActions("whatsapp", [
      {
        name: "send_message",
        description: "Queue a message, or an `image` in base64.",
        inputSchema: {
          type: "object",
          properties: {
            group_jid: { type: "string" },
            image: { type: "string" },
            mimetype: { type: "string" },
          },
        },
      },
    ]);
    expect(send?.description).toContain("'image' in base64 isn't taken");
    expect(send?.input_schema).toEqual({
      type: "object",
      properties: {
        group_jid: { type: "string" },
        image_path: {
          type: "string",
          description: expect.stringContaining("/app/org/home/<path>"),
        },
      },
    });
  });

  test("binds the path apart from what goes to the worker", () => {
    const bound = bindAction(
      "whatsapp",
      "send_message",
      { group_jid: "g1@g.us", text: "hi", image_path: "shots/a.png" },
      ACCOUNT,
    );
    expect(bound.filePath).toBe("shots/a.png");
    expect(bound.arguments).toEqual({
      group_jid: "g1@g.us",
      text: "hi",
      bot: ACCOUNT,
    });
    // A share key may name one too; the send decides whose files it reads.
    expect(
      bindAction(
        "whatsapp",
        "send_message",
        { group_jid: "g1@g.us", image_path: "a.png" },
        ACCOUNT,
        { share: true },
      ).filePath,
    ).toBe("a.png");
    expect(
      bindAction("whatsapp", "send_message", { group_jid: "g1@g.us" }, ACCOUNT)
        .filePath,
    ).toBeNull();
  });

  test("refuses the image's bytes or their type, with or without a path", () => {
    for (const extra of [
      { image: "aGk=" },
      { mimetype: "image/png" },
      { image: "aGk=", mimetype: "image/png" },
      { image: "aGk=", image_path: "a.png" },
      { image: "" },
    ]) {
      for (const share of [false, true]) {
        expect(() =>
          bindAction(
            "whatsapp",
            "send_message",
            { group_jid: "g1@g.us", text: "hi", ...extra },
            ACCOUNT,
            { share },
          ),
        ).toThrow(
          "Studio doesn't take 'image' in base64: save the file in the organization's home folder and pass its path as 'image_path'.",
        );
      }
    }
    for (const image_path of ["", 42, ["a.png"]]) {
      expect(() =>
        bindAction(
          "whatsapp",
          "send_message",
          { group_jid: "g1@g.us", image_path },
          ACCOUNT,
        ),
      ).toThrow("must be a file's path");
    }
  });

  test("no other worker takes a file by path", () => {
    expect(() =>
      bindAction(
        "discord",
        "send_message",
        { channel_id: "c1", text: "hi", image_path: "a.png" },
        ACCOUNT,
      ),
    ).toThrow("doesn't take 'image_path'");
    expect(() =>
      bindAction(
        "slack",
        "send_message",
        { conversation_id: "C1", text: "hi", image_path: "a.png" },
        ACCOUNT,
      ),
    ).toThrow("doesn't take 'image_path'");
    expect(() =>
      bindAction(
        "whatsapp",
        "set_profile",
        { name: "n", image_path: "a.png" },
        ACCOUNT,
      ),
    ).toThrow("doesn't take 'image_path'");
  });
});

describe("shareSendResult", () => {
  test("keeps the outcome and drops the sending account", () => {
    expect(
      shareSendResult({
        id: 7,
        status: "queued",
        position: 3,
        bot: "account-1",
        eta_seconds: 12,
      }),
    ).toEqual({ id: 7, status: "queued", eta_seconds: 12 });
    expect(shareSendResult({ ok: true, bot: "account-1" })).toEqual({
      ok: true,
    });
    expect(
      shareSendResult({ invitee: "5521999999999", invites_left: 2 }),
    ).toEqual({ invites_left: 2 });
    expect(shareSendResult({ invitee: "5521", invites_left: null })).toEqual({
      invites_left: null,
    });
    expect(
      shareSendResult({ link: "https://w.example/p/abc", bot: "account-1" }),
    ).toEqual({ link: "https://w.example/p/abc" });
    expect(shareSendResult("done")).toEqual({});
    expect(shareSendResult(null)).toEqual({});
  });
});

describe("conversationsNamed", () => {
  test("reads the conversation from each source's own argument for the tool", () => {
    expect(conversationArgs("send_message")).toEqual([
      { source: "whatsapp", arg: "group_jid" },
      { source: "discord", arg: "channel_id" },
      { source: "slack", arg: "conversation_id" },
      { source: "jira", arg: "conversation_id" },
      { source: "chat", arg: "conversation_id" },
    ]);
    expect(
      conversationsNamed("send_message", { group_jid: "g@g.us", text: "hi" }),
    ).toEqual([{ source: "whatsapp", conversationId: "g@g.us" }]);
    // Each source's connections are then searched for its own id.
    expect(
      conversationsNamed("send_message", { conversation_id: "C0CLIENT" }),
    ).toEqual([
      { source: "slack", conversationId: "C0CLIENT" },
      { source: "jira", conversationId: "C0CLIENT" },
      { source: "chat", conversationId: "C0CLIENT" },
    ]);
    expect(conversationsNamed("bot_say", { chat: "g@g.us" })).toEqual([
      { source: "whatsapp", conversationId: "g@g.us" },
    ]);
  });

  test("names nothing for a tool without a conversation, or an empty one", () => {
    expect(conversationArgs("list_outbox")).toEqual([]);
    expect(conversationsNamed("list_outbox", { group_jid: "g@g.us" })).toEqual(
      [],
    );
    expect(conversationsNamed("send_message", { group_jid: "" })).toEqual([]);
    expect(conversationsNamed("send_message", { group_jid: 7 })).toEqual([]);
    expect(conversationsNamed("bot_say", { group_jid: "g@g.us" })).toEqual([]);
  });
});

describe("the jira inventory", () => {
  const BOARD = "board:42";
  const ISSUE = "issue:10001";

  test("setup needs channels:manage, sends and writes channels:send, live reads channels:read", () => {
    const scopes = Object.fromEntries(
      inventory()
        .filter(({ source }) => source === "jira")
        .map(({ tool, decision }) => [
          tool,
          typeof decision === "object" ? decision.scope : decision,
        ]),
    );
    expect(scopes).toEqual({
      list_boards: "channels:manage",
      save_board_selection: "channels:manage",
      backfill_board: "channels:manage",
      webhook_setup: "channels:manage",
      disconnect: "channels:manage",
      send_message: "channels:send",
      transition_issue: "channels:send",
      assign_issue: "channels:send",
      edit_labels: "channels:send",
      add_remote_link: "channels:send",
      create_issue: "channels:send",
      list_transitions: "channels:read",
      list_statuses: "channels:read",
      search_issues: "channels:read",
    });
  });

  test("binds the board and the issue's root message, with no account", () => {
    expect(
      bindAction(
        "jira",
        "transition_issue",
        { conversation_id: BOARD, message_id: ISSUE, to: "Done", _viewer: "x" },
        "example.atlassian.net",
      ),
    ).toMatchObject({
      arguments: { conversation_id: BOARD, message_id: ISSUE, to: "Done" },
      conversationId: BOARD,
      messageId: ISSUE,
    });
    expect(
      bindAction(
        "jira",
        "send_message",
        { conversation_id: BOARD, thread: ISSUE, text: "hi" },
        "example.atlassian.net",
      ),
    ).toMatchObject({
      arguments: { conversation_id: BOARD, thread: ISSUE, text: "hi" },
      messageId: ISSUE,
    });
    expect(
      bindAction(
        "jira",
        "search_issues",
        { conversation_id: BOARD, jql: "status = Done" },
        "example.atlassian.net",
      ),
    ).toMatchObject({ conversationId: BOARD, messageId: null });
  });

  test("refuses an argument outside the list, a non-root message and a conversation that isn't a board", () => {
    const bind = (tool: string, args: Record<string, unknown>) => () =>
      bindAction("jira", tool, args, "example.atlassian.net");
    expect(
      bind("edit_labels", {
        conversation_id: BOARD,
        message_id: ISSUE,
        add: ["x"],
        project: "OTHER",
      }),
    ).toThrow("doesn't take 'project'");
    expect(
      bind("transition_issue", {
        conversation_id: BOARD,
        message_id: "comment:40001",
        to: "Done",
      }),
    ).toThrow("'message_id' must name a thread's root message");
    expect(
      bind("send_message", {
        conversation_id: BOARD,
        thread: "change:7",
        text: "hi",
      }),
    ).toThrow("'thread' must name a thread's root message");
    expect(
      bind("send_message", { conversation_id: BOARD, text: "hi" }),
    ).toThrow("'thread' must be a message id");
    expect(
      bind("list_transitions", {
        conversation_id: "C0CLIENT",
        message_id: ISSUE,
      }),
    ).toThrow("of that kind");
  });

  test("a share key sends a comment and runs nothing else", () => {
    expect(
      bindAction(
        "jira",
        "send_message",
        { conversation_id: BOARD, thread: ISSUE, text: "hi" },
        "example.atlassian.net",
        { share: true },
      ).arguments,
    ).toEqual({ conversation_id: BOARD, thread: ISSUE, text: "hi" });
    for (const tool of ["list_transitions", "search_issues", "edit_labels"]) {
      expect(() =>
        bindAction(
          "jira",
          tool,
          { conversation_id: BOARD, message_id: ISSUE },
          "example.atlassian.net",
          { share: true },
        ),
      ).toThrow(`not run '${tool}'`);
    }
    expect(
      listedActions(
        "jira",
        [{ name: "send_message" }, { name: "list_transitions" }],
        { share: true },
      ).map((a) => a.name),
    ).toEqual(["send_message"]);
  });
});

describe("a caller's wrong argument", () => {
  const refusal = (run: () => unknown): unknown => {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error("expected a refusal");
  };

  test("is invalid input, so the REST route answers 400", () => {
    const cases: [string, () => unknown][] = [
      [
        "isn't an action Studio runs",
        () => bindAction("whatsapp", "brand_new_tool", {}, ACCOUNT),
      ],
      [
        "doesn't take 'nope'",
        () =>
          bindAction(
            "whatsapp",
            "send_message",
            { group_jid: "g1@g.us", text: "hi", nope: 1 },
            ACCOUNT,
          ),
      ],
      [
        "'group_jid' must name the conversation",
        () => bindAction("whatsapp", "send_message", { text: "hi" }, ACCOUNT),
      ],
      [
        "'image_path' must be a file's path",
        () =>
          bindAction(
            "whatsapp",
            "send_message",
            { group_jid: "g1@g.us", image_path: "" },
            ACCOUNT,
          ),
      ],
    ];
    for (const [text, run] of cases) {
      const error = refusal(run);
      expect(error, text).toBeInstanceOf(InvalidInputError);
      expect((error as Error).message, text).toContain(text);
    }
  });

  test("a worker's answer Studio can't read stays a failure, not invalid input", () => {
    const spec = actionOf("whatsapp", "list_outbox");
    const error = refusal(() => boundResult(spec, "garbage", ACCOUNT));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(InvalidInputError);
  });
});
