import { describe, expect, it } from "bun:test";
import { dexChannelRows } from "./dex-channel-rows.ts";

const source = (
  name: string,
  over: { on: boolean; default?: boolean; override?: boolean | null },
) => ({
  source: name,
  event_type: name === "jira" ? "comment_created" : "message",
  default: false,
  override: null,
  ...over,
});
const connection = (id: string, from: string, name: string | null = id) => ({
  id,
  source: from,
  external_id: `account-of-${id}`,
  name,
  virtual: false,
});
const entry = (connection_id: string, on: boolean) => ({
  connection_id,
  on,
  name: null,
  source: null,
  virtual: null,
});

/** WhatsApp off and deco.chat on, as the default in code has them. */
const DEFAULTS = [
  source("whatsapp", { on: false }),
  source("chat", { on: true, default: true }),
];

const shape = (rows: ReturnType<typeof dexChannelRows>) =>
  rows.map((r) => [r.nested ? `  ${r.label}` : r.label, r.on]);

describe("dexChannelRows", () => {
  it("lists the defaults first, and another source once the org has it", () => {
    const view = { sources: DEFAULTS, connections: [] };
    expect(shape(dexChannelRows(view, []))).toEqual([["deco.chat", true]]);
    expect(dexChannelRows(view, [])[0]?.unused).toBe(true);
    expect(
      shape(dexChannelRows(view, [connection("wpp", "whatsapp")])),
    ).toEqual([
      ["deco.chat", true],
      ["WhatsApp", false],
    ]);
  });

  it("keeps a source the org set, with no connection of it left", () => {
    const view = {
      sources: [source("slack", { on: true, override: true })],
      connections: [],
    };
    expect(shape(dexChannelRows(view, []))).toEqual([["Slack", true]]);
  });

  it("lists the connections of a source with more than one, or with one set by itself", () => {
    const view = { sources: DEFAULTS, connections: [entry("a", false)] };
    const a = connection("a", "chat");
    expect(shape(dexChannelRows(view, [a]))).toEqual([
      ["deco.chat", true],
      ["  a", false],
    ]);
    const two = [a, connection("b", "chat", null)];
    expect(
      shape(dexChannelRows({ sources: DEFAULTS, connections: [] }, two)),
    ).toEqual([
      ["deco.chat", true],
      ["  a", true],
      ["  account-of-b", true],
    ]);
  });

  it("writes an entry when a switch leaves the default, and clears it on the way back", () => {
    const connections = [connection("a", "chat"), connection("b", "chat")];
    const changes = (view: Parameters<typeof dexChannelRows>[0]) =>
      dexChannelRows(view, connections).map((r) => r.change);
    const chat = (on: boolean | null) => ({
      sources: [{ source: "chat", event_type: "message", on }],
    });
    const one = (connection_id: string, on: boolean | null) => ({
      connections: [{ connection_id, on }],
    });

    expect(
      changes({
        sources: [source("chat", { on: true, default: true })],
        connections: [],
      }),
    ).toEqual([chat(false), one("a", false), one("b", false)]);
    expect(
      changes({
        sources: [
          source("chat", { on: false, default: true, override: false }),
        ],
        connections: [entry("a", true)],
      }),
    ).toEqual([chat(null), one("a", null), one("b", true)]);
  });
});
