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
  setConnectWaitsResumer,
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

  test("only a whatsapp group tells the built-in Dex how to speak there", () => {
    const group = "120363000000000000@g.us";
    expect(
      CHANNEL_SOURCES.filter(
        (s) => providerOf(s).dexGuide?.(group, "bot") != null,
      ),
    ).toEqual(["whatsapp"]);
  });
});

describe("announceConnected", () => {
  afterEach(() => {
    delete jiraProvider.onConnected;
    delete chatProvider.onConnected;
    setConnectWaitsResumer(null);
  });

  test("tells the sources only when no conversation in Studio waited, or the lookup failed", async () => {
    const heard: string[] = [];
    chatProvider.onConnected = async (_org, connectionId) => {
      heard.push(connectionId);
    };
    const asked: unknown[] = [];
    setConnectWaitsResumer(async (connected) => {
      asked.push(connected);
      if (connected.connectionId === "conn_down") throw new Error("down");
      return connected.connectionId === "conn_waited";
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await announceConnected("org_1", "conn_waited", "repository", "host/a/b");
      await announceConnected("org_1", "conn_unknown");
      await announceConnected("org_1", "conn_down");
      expect(asked[0]).toEqual({
        organizationId: "org_1",
        connectionId: "conn_waited",
        app: "repository",
        name: "host/a/b",
      });
      expect(heard).toEqual(["conn_unknown", "conn_down"]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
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
