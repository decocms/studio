import { describe, expect, test } from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import { AuthTransport } from "@/mcp-clients/outbound/transports/auth";
import { withHubSentFile } from "./hub-send-file";

const MB = 1024 * 1024;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function png(size = PNG.length + 4) {
  const bytes = new Uint8Array(size);
  bytes.set(PNG);
  return bytes;
}

/** A context whose home folder holds `files`, and the paths it read. */
function filesOf(files: Record<string, Uint8Array>) {
  const reads: string[] = [];
  const ctx = {
    auth: { user: { id: "user_1" } },
    access: { can: async (resource: string) => resource === "ORG_FS_READ" },
    orgFs: {
      stat: async (volume: string, path: string) => {
        const file = volume === "home" ? files[path] : undefined;
        return file ? { kind: "file", size: file.byteLength } : null;
      },
      read: async (volume: string, path: string) => {
        reads.push(`${volume}:${path}`);
        return files[path] as Uint8Array;
      },
    },
  } as unknown as StudioContext;
  return { ctx, reads };
}

const hubSend = (args: Record<string, unknown>) => ({
  name: "org_channel_tool",
  arguments: {
    source: "whatsapp",
    tool: "send_message",
    arguments: { group_jid: "5521999990000@s.whatsapp.net", ...args },
  },
});

describe("withHubSentFile", () => {
  test("reads the image the hub's send_message names by path and sends its bytes instead", async () => {
    const bytes = png();
    const { ctx, reads } = filesOf({ "shots/hero.png": bytes });
    const sent = await withHubSentFile(
      hubSend({ text: "caption", image_path: "/app/org/home/shots/hero.png" }),
      ctx,
    );
    expect(sent).toEqual({
      name: "org_channel_tool",
      arguments: {
        source: "whatsapp",
        tool: "send_message",
        arguments: {
          group_jid: "5521999990000@s.whatsapp.net",
          text: "caption",
          image: Buffer.from(bytes).toString("base64"),
          mimetype: "image/png",
        },
      },
    });
    expect(reads).toEqual(["home:shots/hero.png"]);
  });

  test("refuses a path outside the home folder, and reads nothing", async () => {
    const { ctx, reads } = filesOf({ "a.png": png() });
    for (const image_path of [
      "../a.png",
      "/app/org/home/../output/a.png",
      "/app/org/output/a.png",
      "/app/org/.uploads/t/a.png",
      "/etc/passwd",
    ]) {
      await expect(
        withHubSentFile(hubSend({ image_path }), ctx),
        image_path,
      ).rejects.toThrow("must be a file in the organization's home folder");
    }
    expect(reads).toEqual([]);
  });

  test("refuses a file past 5 MB or of another type, naming why", async () => {
    const { ctx, reads } = filesOf({
      "big.png": png(5 * MB + 1),
      "notes.png": new TextEncoder().encode("hello"),
    });
    await expect(
      withHubSentFile(hubSend({ image_path: "big.png" }), ctx),
    ).rejects.toThrow("'image_path' is larger than 5 MB.");
    await expect(
      withHubSentFile(hubSend({ image_path: "notes.png" }), ctx),
    ).rejects.toThrow("'image_path' is not a JPEG, PNG or WebP image.");
    expect(reads).toEqual(["home:notes.png"]);
  });

  test("refuses both a path and base64, or a path that isn't a string", async () => {
    const { ctx } = filesOf({ "a.png": png() });
    await expect(
      withHubSentFile(hubSend({ image_path: "a.png", image: "aGk=" }), ctx),
    ).rejects.toThrow("not both");
    await expect(
      withHubSentFile(hubSend({ image_path: 42 }), ctx),
    ).rejects.toThrow("'image_path' must be a file's path.");
  });

  test("leaves a send without image_path as it was", async () => {
    const { ctx, reads } = filesOf({});
    for (const args of [{ text: "hi" }, { text: "hi", image: "aGk=" }]) {
      const params = hubSend(args);
      expect(await withHubSentFile(params, ctx)).toBe(params);
    }
    expect(reads).toEqual([]);
  });

  test("leaves every other tool as it was, even with an image_path", async () => {
    const { ctx, reads } = filesOf({ "a.png": png() });
    const others = [
      { name: "SOME_TOOL", arguments: { image_path: "a.png" } },
      {
        name: "call_channel_tool",
        arguments: {
          source: "whatsapp",
          tool: "send_message",
          arguments: { image_path: "a.png" },
        },
      },
      {
        name: "org_channel_tool",
        arguments: {
          source: "whatsapp",
          tool: "bot_say",
          arguments: { image_path: "a.png" },
        },
      },
      {
        name: "org_channel_tool",
        arguments: {
          source: "slack",
          tool: "send_message",
          arguments: { image_path: "a.png" },
        },
      },
      { name: "org_channel_tool" },
    ];
    for (const params of others) {
      expect(await withHubSentFile(params, ctx)).toBe(params);
    }
    expect(reads).toEqual([]);
  });
});

describe("AuthTransport", () => {
  test("forwards the hub's send_message with the image read in", async () => {
    const sent: unknown[] = [];
    const inner = {
      send: async (message: unknown) => {
        sent.push(message);
      },
      close: async () => {},
    } as any;
    const bytes = png();
    const { ctx } = filesOf({ "hero.png": bytes });
    const transport = new AuthTransport(inner, {
      ctx,
      connection: { id: "conn_channels" } as any,
      superUser: true,
    });
    await transport.send({
      jsonrpc: "2.0",
      id: "1",
      method: "tools/call",
      params: hubSend({ image_path: "hero.png" }),
    } as any);
    expect(sent).toEqual([
      {
        jsonrpc: "2.0",
        id: "1",
        method: "tools/call",
        params: hubSend({
          image: Buffer.from(bytes).toString("base64"),
          mimetype: "image/png",
        }),
      },
    ]);
  });
});
