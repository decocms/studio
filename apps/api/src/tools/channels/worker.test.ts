import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { getSettings, type Settings, setGlobalSettings } from "@/settings";
import { ChannelRefusal, redacted } from "./refusal";
import {
  callWorkerTool,
  forwardedArguments,
  notifyConnected,
  payloadOf,
  rpcMessageOf,
  showWhatsappSeen,
  workerOf,
} from "./worker";

describe("workerOf", () => {
  const original = getSettings();
  const configure = (workers: Settings["channelsWorkers"]) =>
    setGlobalSettings({ ...original, channelsWorkers: workers });
  afterEach(() => setGlobalSettings(original));

  test("gives the source's worker and its own token", () => {
    configure({
      whatsapp: { url: "http://wa.test", token: "wa-token" },
      discord: { url: "http://discord.test", token: "discord-token" },
    });
    expect(workerOf("whatsapp")).toEqual({
      origin: "http://wa.test",
      token: "wa-token",
    });
    expect(workerOf("discord")).toEqual({
      origin: "http://discord.test",
      token: "discord-token",
    });
  });

  test("without any worker, channel actions aren't configured", () => {
    configure({});
    expect(() => workerOf("whatsapp")).toThrow(
      "Channel actions aren't configured on this Studio.",
    );
  });

  test("a source without its own worker says so", () => {
    configure({ discord: { url: "http://worker.test", token: "t" } });
    expect(() => workerOf("whatsapp")).toThrow(
      "whatsapp has no worker configured.",
    );
    expect(() => workerOf("toString")).toThrow(
      "toString has no worker configured.",
    );
  });

  test("a call to an unconfigured worker fails before any request", async () => {
    configure({});
    await expect(
      callWorkerTool("whatsapp", "bot_say", {}, "member@example.com"),
    ).rejects.toThrow("aren't configured");
  });
});

describe("rpcMessageOf", () => {
  test("reads a plain JSON answer", () => {
    expect(rpcMessageOf('{"jsonrpc":"2.0","id":1,"result":{"a":1}}')).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { a: 1 },
    } as never);
  });

  test("reads the answer out of SSE frames, past a notification before it", () => {
    const body = [
      "event: message",
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}',
      "",
      "",
    ].join("\n");
    expect(rpcMessageOf(body).result).toEqual({ tools: [] });
  });

  test("joins a message split over several data lines", () => {
    const body = 'data: {"id":1,\r\ndata: "error":{"message":"no"}}\r\n\r\n';
    expect(rpcMessageOf(body).error).toEqual({ message: "no" });
  });

  test("throws when no frame holds an answer, or the body isn't JSON", () => {
    expect(() => rpcMessageOf('data: {"method":"ping"}\n\n')).toThrow(
      "no answer",
    );
    expect(() => rpcMessageOf("<html>")).toThrow();
  });
});

describe("payloadOf", () => {
  test("prefers structured content", () => {
    expect(
      payloadOf({
        structuredContent: { sent: true },
        content: [{ type: "text", text: '{"other":1}' }],
      }),
    ).toEqual({ sent: true });
  });

  test("parses text as JSON, else returns it as text, else null", () => {
    expect(payloadOf({ content: [{ type: "text", text: '{"a":1}' }] })).toEqual(
      { a: 1 },
    );
    expect(payloadOf({ content: [{ type: "text", text: "done" }] })).toBe(
      "done",
    );
    expect(payloadOf({})).toBeNull();
  });

  test("turns a worker error into a thrown error with the worker's text", () => {
    expect(() =>
      payloadOf({
        isError: true,
        content: [{ type: "text", text: "number not paired" }],
      }),
    ).toThrow("number not paired");
    expect(() => payloadOf({ isError: true })).toThrow("refused");
  });
});

describe("forwardedArguments", () => {
  test("drops every field only Studio writes and stamps the viewer", () => {
    const args = {
      chat: "c1",
      _viewer: "someone-else@example.com",
      _org: "o",
      _member: {},
      _owner: "x",
      _access: "admin",
      _on_behalf_of: "anyone@example.com",
    };
    expect(forwardedArguments(args, { viewer: "me@example.com" })).toEqual({
      chat: "c1",
      _viewer: "me@example.com",
    });
    expect(args._viewer).toBe("someone-else@example.com");
  });

  test("stamps who asked when the worker acts as someone else", () => {
    expect(
      forwardedArguments(
        { chat: "c1", _on_behalf_of: "anyone@example.com" },
        {
          viewer: "key-creator@example.com",
          onBehalfOf: "member@example.com (org org_example)",
        },
      ),
    ).toEqual({
      chat: "c1",
      _viewer: "key-creator@example.com",
      _on_behalf_of: "member@example.com (org org_example)",
    });
  });
});

describe("redacted", () => {
  test("takes emails, chat ids, snowflakes, account ids and phones out", () => {
    expect(
      redacted(
        "Bot 123456789012345678 can't send there. Bots that can: 223456789012345678, n_ab12cd34. Owner owner@example.com, chat 5500000000009@g.us, phone +55 11 99999-0000.",
      ),
    ).toBe(
      "Bot [id] can't send there. Bots that can: [id], [id]. Owner [email], chat [chat], phone [id].",
    );
  });

  test("keeps plain refusals and caps long ones", () => {
    expect(redacted("This number isn't paired.")).toBe(
      "This number isn't paired.",
    );
    expect(redacted("message longer than 4096 characters")).toBe(
      "message longer than 4096 characters",
    );
    expect(redacted("x ".repeat(300)).length).toBeLessThanOrEqual(201);
  });

  test("a worker's refusal shows the redacted words and keeps the original aside", () => {
    try {
      payloadOf({
        isError: true,
        content: [{ type: "text", text: "Owner is owner@example.com" }],
      });
      throw new Error("not refused");
    } catch (error) {
      expect(error).toBeInstanceOf(ChannelRefusal);
      expect((error as ChannelRefusal).message).toBe("Owner is [email]");
      expect((error as ChannelRefusal).detail).toBe(
        "Owner is owner@example.com",
      );
    }
  });
});

describe("showWhatsappSeen", () => {
  const original = getSettings();
  let calls: { name: string; arguments: Record<string, unknown> }[] = [];
  let refused: string | null = null;
  const worker = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { params } = (await req.json()) as {
        params: (typeof calls)[number];
      };
      calls.push(params);
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result:
          params.name === refused
            ? { isError: true, content: [{ type: "text", text: "offline" }] }
            : { structuredContent: { ok: true } },
      });
    },
  });
  beforeEach(() => {
    setGlobalSettings({
      ...original,
      channelsWorkers: {
        whatsapp: { url: worker.url.origin, token: "wa-token" },
      },
    });
    calls = [];
    refused = null;
  });
  afterEach(() => setGlobalSettings(original));
  afterAll(() => worker.stop(true));

  const DM = "5511999990001@s.whatsapp.net";
  const GROUP = "120363000000000001@g.us";
  const show = async (kind: string | null, conversationId: string) => {
    calls = [];
    await showWhatsappSeen(
      { externalId: "n_1", kind },
      { conversationId, externalId: "m-1" },
    );
    return calls.map((c) => c.name).sort();
  };

  test("a bot number shows it read or reacts, and types; a person's number shows nothing", async () => {
    expect(await show("cloud", DM)).toEqual(["typing"]);
    expect(calls[0]?.arguments).toEqual({
      bot: "n_1",
      chat: DM,
      message_id: "m-1",
      _viewer: "dex@deco.bot",
    });
    expect(await show("bot", DM)).toEqual(["mark_read", "typing"]);
    expect(await show("bot", GROUP)).toEqual(["react_message", "typing"]);
    expect(
      calls.find((c) => c.name === "react_message")?.arguments,
    ).toMatchObject({ chat: GROUP, message_id: "m-1", emoji: "👀" });
    for (const kind of ["indexer", null]) {
      expect(await show(kind, GROUP)).toEqual([]);
    }
  });

  test("one refused doesn't stop the other, and is told", async () => {
    refused = "react_message";
    await expect(show("bot", GROUP)).rejects.toThrow("offline");
    expect(calls.map((c) => c.name).sort()).toEqual([
      "react_message",
      "typing",
    ]);
  });
});

describe("notifyConnected", () => {
  const original = getSettings();
  let received: { path: string; auth: string | null; body: unknown }[] = [];
  let status = 202;
  const worker = Bun.serve({
    port: 0,
    fetch: async (req) => {
      received.push({
        path: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
        body: await req.json(),
      });
      return new Response(null, { status });
    },
  });
  const configure = (workers: Settings["channelsWorkers"]) =>
    setGlobalSettings({ ...original, channelsWorkers: workers });
  afterEach(() => {
    setGlobalSettings(original);
    received = [];
    status = 202;
  });
  afterAll(() => worker.stop(true));

  test("tells the WhatsApp worker which org's connection was authorized, with its token", async () => {
    configure({
      whatsapp: { url: worker.url.origin, token: "wa-token" },
      discord: { url: "http://discord.invalid", token: "discord-token" },
    });
    const before = Date.now();
    await notifyConnected("org_1", "conn_1");
    expect(received).toEqual([
      {
        path: "/api/studio/connected",
        auth: "Bearer wa-token",
        body: expect.any(Object),
      },
    ]);
    const body = received[0]?.body as Record<string, unknown>;
    expect(body).toEqual({
      org_id: "org_1",
      connection_id: "conn_1",
      token_at: expect.any(String),
    });
    expect(Date.parse(String(body.token_at))).toBeGreaterThanOrEqual(
      before - 1000,
    );
  });

  test("names the app that authorized the connection only when given", async () => {
    configure({ whatsapp: { url: worker.url.origin, token: "wa-token" } });
    await notifyConnected("org_1", "conn_1", "wordpress-selfhosted");
    await notifyConnected("org_1", "conn_2");
    const [withApp, withoutApp] = received.map(
      (r) => r.body as Record<string, unknown>,
    );
    expect(withApp?.app).toBe("wordpress-selfhosted");
    expect(withoutApp).toBeDefined();
    expect("app" in (withoutApp ?? {})).toBe(false);
  });

  test("bounds and cleans what it names, and leaves out a name with nothing in it", async () => {
    configure({ whatsapp: { url: worker.url.origin, token: "wa-token" } });
    const long = `github.com/octo/${"x".repeat(300)}`;
    const names = [
      "github.com/octo/site",
      long,
      "github.com/octo/\nsi\u0000t\u202ee\u2028",
      "\n\u202e",
      "",
      undefined,
    ];
    for (const name of names)
      await notifyConnected("org_1", "repo_1", "repository", name);
    expect(
      received.map((r) => (r.body as Record<string, unknown>).name),
    ).toEqual([
      "github.com/octo/site",
      long.slice(0, 200),
      "github.com/octo/site",
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("sends nothing when this Studio has no WhatsApp worker", async () => {
    configure({ discord: { url: worker.url.origin, token: "discord-token" } });
    await notifyConnected("org_1", "conn_1");
    configure({});
    await notifyConnected("org_1", "conn_1");
    expect(received).toEqual([]);
  });

  test("a worker that refuses or can't be reached never throws", async () => {
    configure({ whatsapp: { url: worker.url.origin, token: "wa-token" } });
    status = 500;
    await expect(notifyConnected("org_1", "conn_1")).resolves.toBeUndefined();
    configure({ whatsapp: { url: "http://127.0.0.1:9", token: "wa-token" } });
    await expect(notifyConnected("org_1", "conn_1")).resolves.toBeUndefined();
  });
});
