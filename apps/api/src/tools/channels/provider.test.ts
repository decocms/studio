import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  CHANNEL_WORKER_SOURCES,
  getSettings,
  type Settings,
  setGlobalSettings,
} from "@/settings";
import { chatProvider } from "./native/chat";
import { jiraProvider } from "./native/jira";
import {
  announceConnected,
  CHANNEL_SOURCES,
  type ChannelProvider,
  providerOf,
  runProviderCall,
  showMessageSeen,
  workerProvider,
} from "./provider";
import { ChannelRefusal } from "./refusal";
import { WORKER_ACTIONS } from "./worker-actions";

const call = {
  ctx: null as never,
  target: { organizationId: "org_example", connectionId: "chan_example" },
  tool: "send_message",
  args: { text: "secret words" },
  actor: { viewer: "member@example.com" },
};

/** A provider whose `callTool` is `run`. */
const fake = (run: ChannelProvider["callTool"]): ChannelProvider => ({
  ...workerProvider("whatsapp"),
  source: "example",
  callTool: run,
});

describe("providerOf", () => {
  test("a native source gets Studio's own provider, any other its worker's", () => {
    expect(providerOf("jira")).toBe(jiraProvider);
    expect(providerOf("chat")).toBe(chatProvider);
    for (const source of CHANNEL_WORKER_SOURCES) {
      expect(providerOf(source)).toMatchObject({
        source,
        runtime: "worker",
        credential: "connection-token",
        actions: WORKER_ACTIONS[source],
      });
    }
    expect(CHANNEL_SOURCES).toEqual([
      ...CHANNEL_WORKER_SOURCES,
      "jira",
      "chat",
    ]);
  });

  test("an unknown source is a worker's with nothing inventoried", () => {
    for (const source of ["telegram", "constructor", "toString"]) {
      expect(providerOf(source).actions).toEqual({});
    }
  });

  test("only whatsapp waits to hear a connection was authorized", () => {
    expect(
      CHANNEL_SOURCES.filter((s) => providerOf(s).onConnected !== undefined),
    ).toEqual(["whatsapp"]);
  });
});

describe("showMessageSeen", () => {
  const message = {
    connectionId: "chan_example",
    conversationId: "room-1",
    externalId: "m-1",
  };
  const show = (account: { source: string; linked: boolean }) =>
    showMessageSeen({
      actionTarget: async () => ({
        externalId: "bot-1",
        kind: "bot",
        ownerEmail: null,
        ...account,
      }),
    })("org_example", message);
  afterEach(() => {
    delete chatProvider.showSeen;
  });

  test("the provider shows it, only for a linked connection", async () => {
    const shown: unknown[] = [];
    chatProvider.showSeen = async ({ externalId }, m) => {
      shown.push([externalId, m]);
    };
    await show({ source: "chat", linked: false });
    expect(shown).toEqual([]);
    await show({ source: "chat", linked: true });
    expect(shown).toEqual([["bot-1", message]]);
    // One that shows nothing.
    await expect(
      show({ source: "jira", linked: true }),
    ).resolves.toBeUndefined();
  });

  test("only whatsapp shows it", () => {
    expect(
      CHANNEL_SOURCES.filter((s) => providerOf(s).showSeen !== undefined),
    ).toEqual(["whatsapp"]);
  });
});

describe("announceConnected", () => {
  afterEach(() => {
    delete jiraProvider.onConnected;
    delete chatProvider.onConnected;
  });

  test("a source that fails, at once or later, is logged and never rejects; the others still hear", async () => {
    const heard: unknown[] = [];
    chatProvider.onConnected = async (...args) => {
      heard.push(args);
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const onConnected of [
        async () => {
          throw new Error("down");
        },
        () => {
          throw new Error("down");
        },
      ]) {
        jiraProvider.onConnected = onConnected;
        await expect(
          announceConnected("org_1", "repo_1", "repository", "host/a/b"),
        ).resolves.toBeUndefined();
      }
      expect(warn.mock.calls).toEqual([
        ["[channels] connected notice failed at jira: down"],
        ["[channels] connected notice failed at jira: down"],
      ]);
      expect(heard).toEqual([
        ["org_1", "repo_1", "repository", "host/a/b"],
        ["org_1", "repo_1", "repository", "host/a/b"],
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("a worker provider", () => {
  const original = getSettings();
  const configure = (workers: Settings["channelsWorkers"]) =>
    setGlobalSettings({ ...original, channelsWorkers: workers });
  afterEach(() => setGlobalSettings(original));

  test("is ready only with its worker configured", async () => {
    configure({ discord: { url: "http://worker.test", token: "t" } });
    await expect(
      workerProvider("discord").ready(call.ctx, call.target),
    ).resolves.toBeUndefined();
    await expect(
      workerProvider("whatsapp").ready(call.ctx, call.target),
    ).rejects.toThrow("whatsapp has no worker configured.");
  });
});

describe("runProviderCall", () => {
  test("gives the provider a signal and its answer back", async () => {
    let signal: AbortSignal | undefined;
    const result = await runProviderCall(
      fake(async (c) => {
        signal = c.signal;
        return { ok: true, tool: c.tool };
      }),
      call,
    );
    expect(result).toEqual({ ok: true, tool: "send_message" });
    expect(signal?.aborted).toBe(false);
  });

  test("cuts off a provider that doesn't answer in time, signal or not", async () => {
    let signal: AbortSignal | undefined;
    await expect(
      runProviderCall(
        fake((c) => {
          signal = c.signal;
          return new Promise(() => {});
        }),
        call,
        20,
      ),
    ).rejects.toThrow("example didn't answer in time.");
    expect(signal?.aborted).toBe(true);
  });

  test("logs a refusal's own words, never the arguments, and passes on the redacted ones", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const refused = runProviderCall(
        fake(async () => {
          throw new ChannelRefusal("Owner is owner@example.com");
        }),
        call,
      );
      await expect(refused).rejects.toBeInstanceOf(ChannelRefusal);
      await expect(refused).rejects.toThrow("Owner is [email]");
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0]?.[0]);
      expect(JSON.parse(logged)).toEqual({
        event: "channels_action_refused",
        source: "example",
        tool: "send_message",
        detail: "Owner is owner@example.com",
      });
      expect(logged).not.toContain("secret words");
    } finally {
      warn.mockRestore();
    }
  });

  test("passes any other error on as it is, unlogged", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        runProviderCall(
          fake(async () => {
            throw new Error("'conversation_id' must name the conversation.");
          }),
          call,
        ),
      ).rejects.toThrow("'conversation_id' must name the conversation.");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
