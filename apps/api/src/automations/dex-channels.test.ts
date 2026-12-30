import { describe, expect, it } from "bun:test";
import type { ChannelConnection } from "@/storage/channels";
import {
  applyDexChanges,
  dexChangeRefusal,
  dexChannelsView,
  dexSourceEvents,
} from "./dex-channels";

const connection = (
  id: string,
  source: string,
  extra: Partial<ChannelConnection> = {},
): ChannelConnection => ({
  id,
  source,
  external_id: `ext-${id}`,
  name: null,
  kind: null,
  created_by: null,
  created_at: "2026-12-22T00:00:00.000Z",
  updated_at: "2026-12-22T00:00:00.000Z",
  last_event_at: null,
  webhook_verified_at: null,
  virtual: false,
  ...extra,
});

describe("dexSourceEvents", () => {
  it("is a source's conversational events", () => {
    expect(dexSourceEvents("chat")).toEqual(["message"]);
    expect(dexSourceEvents("whatsapp")).toEqual(["message"]);
    expect(dexSourceEvents("jira")).toEqual(["comment_created"]);
  });
});

describe("applyDexChanges", () => {
  it("sets entries on or off, in order", () => {
    expect(
      applyDexChanges({}, [
        { source: "whatsapp", event_type: "message", on: true },
        { source: "chat", event_type: "message", on: false },
        { connection_id: "chan_a", on: false },
        { source: "whatsapp", event_type: "message", on: false },
      ]),
    ).toEqual({
      sources: { whatsapp: { message: false }, chat: { message: false } },
      connections: { chan_a: false },
    });
  });

  it("clears an entry back to the default, dropping what is left empty", () => {
    const overrides = {
      sources: { whatsapp: { message: true }, chat: { message: false } },
      connections: { chan_a: true },
    };
    expect(
      applyDexChanges(overrides, [
        { source: "whatsapp", event_type: "message", on: null },
        { connection_id: "chan_a", on: null },
      ]),
    ).toEqual({ sources: { chat: { message: false } } });
    expect(
      applyDexChanges(overrides, [
        { source: "whatsapp", event_type: "message", on: null },
        { source: "chat", event_type: "message", on: null },
        { connection_id: "chan_a", on: null },
        // Clearing what isn't there changes nothing.
        { connection_id: "chan_gone", on: null },
      ]),
    ).toEqual({});
    // The input is left as it was.
    expect(overrides.sources.whatsapp).toEqual({ message: true });
  });
});

describe("dexChangeRefusal", () => {
  const connections = [connection("chan_a", "whatsapp")];

  it("takes a source's conversational event, and the org's connections", () => {
    expect(
      dexChangeRefusal(
        { source: "jira", event_type: "comment_created", on: true },
        connections,
      ),
    ).toBeNull();
    expect(
      dexChangeRefusal({ connection_id: "chan_a", on: true }, connections),
    ).toBeNull();
    // Clearing a connection that is gone is fine.
    expect(
      dexChangeRefusal({ connection_id: "chan_gone", on: null }, connections),
    ).toBeNull();
  });

  it("refuses an unknown source, an event Dex can't take there, and another org's connection", () => {
    expect(
      dexChangeRefusal(
        { source: "telegram", event_type: "message", on: true },
        connections,
      ),
    ).toContain("Unknown channel source");
    expect(
      dexChangeRefusal(
        { source: "jira", event_type: "message", on: true },
        connections,
      ),
    ).toContain("comment_created");
    expect(
      dexChangeRefusal(
        { source: "jira", event_type: "issue_created", on: true },
        connections,
      ),
    ).not.toBeNull();
    expect(
      dexChangeRefusal({ connection_id: "chan_b", on: false }, connections),
    ).toContain("not a channel connection");
  });
});

describe("dexChannelsView", () => {
  const row = (
    view: ReturnType<typeof dexChannelsView>,
    source: string,
    eventType: string,
  ) =>
    view.sources.find((s) => s.source === source && s.event_type === eventType);

  it("by default: deco.chat messages and Jira comments on, worker channels off, no warning", () => {
    const view = dexChannelsView({}, []);
    expect(row(view, "chat", "message")).toEqual({
      source: "chat",
      event_type: "message",
      on: true,
      default: true,
      override: null,
    });
    expect(row(view, "jira", "comment_created")?.on).toBe(true);
    expect(row(view, "whatsapp", "message")).toMatchObject({
      on: false,
      default: false,
      override: null,
    });
    expect(view.connections).toEqual([]);
    expect(view.warnings).toEqual([]);
  });

  it("marks the org's overrides, names its connections, and warns where a worker channel is on", () => {
    const view = dexChannelsView(
      {
        sources: { whatsapp: { message: true }, chat: { message: false } },
        connections: { chan_group: true, chan_room: false, chan_gone: true },
      },
      [
        connection("chan_group", "slack", { name: "Ops", virtual: true }),
        connection("chan_room", "chat"),
      ],
    );
    expect(row(view, "whatsapp", "message")).toMatchObject({
      on: true,
      default: false,
      override: true,
    });
    expect(row(view, "chat", "message")).toMatchObject({
      on: false,
      default: true,
      override: false,
    });
    expect(view.connections).toEqual([
      {
        connection_id: "chan_group",
        on: true,
        name: "Ops",
        source: "slack",
        virtual: true,
      },
      {
        connection_id: "chan_room",
        on: false,
        name: "ext-chan_room",
        source: "chat",
        virtual: false,
      },
      {
        connection_id: "chan_gone",
        on: true,
        name: null,
        source: null,
        virtual: null,
      },
    ]);
    expect(view.warnings).toHaveLength(2);
    expect(view.warnings.join(" ")).toContain("whatsapp");
    expect(view.warnings.join(" ")).toContain("Ops");
  });

  it("warns of a starter added on a worker channel, not on one Studio answers", () => {
    const view = dexChannelsView(
      {},
      [
        connection("chan_groups", "whatsapp", { name: "Groups" }),
        connection("chan_room", "chat"),
      ],
      [
        { connection_id: "chan_groups" },
        { connection_id: "chan_room" },
        { connection_id: "chan_gone" },
      ],
    );
    expect(view.warnings).toHaveLength(1);
    expect(view.warnings[0]).toContain("Groups");
  });
});
