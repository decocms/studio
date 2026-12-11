import { describe, expect, it } from "bun:test";
import {
  autoTickOf,
  changeSummary,
  PICKER_SOURCES,
  type PickerRow,
  pickerAccess,
  pickerOf,
  tickedIds,
} from "./ingest-picker.ts";

const SPACE_ACTIONS = [
  "list_account_spaces",
  "save_space_selection",
  "set_auto_tick",
];

const space = (over: Record<string, unknown>) => ({
  id: "spaces/aaa",
  name: "Project room",
  space_type: "SPACE",
  external_user_allowed: false,
  external_members: 0,
  members: 4,
  last_active_time: "2026-12-01T10:00:00.000Z",
  ticked: false,
  indexed: false,
  ...over,
});

describe("pickerOf", () => {
  it("needs both the list and the save action", () => {
    expect(pickerOf("gchat", SPACE_ACTIONS)?.list).toBe("list_account_spaces");
    expect(pickerOf("gchat", ["list_account_spaces"])).toBeNull();
    expect(pickerOf("gchat", ["save_space_selection"])).toBeNull();
    expect(pickerOf("gchat", [])).toBeNull();
  });

  it("offers auto-tick only when set_auto_tick is listed", () => {
    expect(pickerOf("teams", SPACE_ACTIONS)?.autoTick).not.toBeNull();
    expect(
      pickerOf("teams", ["list_account_spaces", "save_space_selection"])
        ?.autoTick,
    ).toBeNull();
  });

  it("leaves WhatsApp and Grain out", () => {
    expect(PICKER_SOURCES.has("whatsapp")).toBe(false);
    expect(
      pickerOf("whatsapp", ["list_number_groups", "save_selection"]),
    ).toBeNull();
    expect(pickerOf("grain", SPACE_ACTIONS)).toBeNull();
  });

  it("picks the source's own tools, not another source's", () => {
    expect(pickerOf("slack", SPACE_ACTIONS)).toBeNull();
    expect(
      pickerOf("discord", ["list_bot_channels", "save_channel_selection"])
        ?.refreshable,
    ).toBe(false);
  });
});

describe("gchat rows", () => {
  const picker = pickerOf("gchat", SPACE_ACTIONS);
  if (!picker) throw new Error("no gchat picker");

  it("reads spaces into rows", () => {
    const rows = picker.rows({
      spaces: [
        space({ id: "spaces/a", ticked: true, indexed: true }),
        space({
          id: "spaces/b",
          name: "Client group",
          space_type: "GROUP_CHAT",
          external_members: 2,
          indexed: true,
        }),
        space({
          id: "spaces/c",
          name: "Someone",
          space_type: "DIRECT_MESSAGE",
          last_active_time: null,
        }),
      ],
    });
    expect(rows).toEqual([
      {
        id: "spaces/a",
        name: "Project room",
        kind: "space",
        place: null,
        ticked: true,
        indexedElsewhere: false,
        externalMembers: 0,
        members: 4,
        lastActiveAt: "2026-12-01T10:00:00.000Z",
        readable: true,
      },
      {
        id: "spaces/b",
        name: "Client group",
        kind: "group",
        place: null,
        ticked: false,
        indexedElsewhere: true,
        externalMembers: 2,
        members: 4,
        lastActiveAt: "2026-12-01T10:00:00.000Z",
        readable: true,
      },
      {
        id: "spaces/c",
        name: "Someone",
        kind: "dm",
        place: null,
        ticked: false,
        indexedElsewhere: false,
        externalMembers: 0,
        members: 4,
        lastActiveAt: null,
        readable: true,
      },
    ]);
  });

  it("counts indexed_by_other when a worker still sends it", () => {
    const [row] =
      picker.rows({
        spaces: [space({ indexed: false, indexed_by_other: "acct_other" })],
      }) ?? [];
    expect(row?.indexedElsewhere).toBe(true);
  });

  it("leaves an unknown space type unlabelled", () => {
    const [row] = picker.rows({ spaces: [space({ space_type: "NEW" })] }) ?? [];
    expect(row?.kind).toBeNull();
  });

  it("returns null for an answer it doesn't understand", () => {
    expect(picker.rows(null)).toBeNull();
    expect(picker.rows({})).toBeNull();
    expect(picker.rows({ spaces: [{ id: 1 }] })).toBeNull();
    expect(picker.rows({ conversations: [] })).toBeNull();
  });

  it("saves the exact set, once each", () => {
    expect(picker.saveArguments(["spaces/a", "spaces/b", "spaces/a"])).toEqual({
      space_ids: ["spaces/a", "spaces/b"],
    });
    expect(picker.saveArguments([])).toEqual({ space_ids: [] });
  });

  it("auto-ticks Google's space types", () => {
    expect(picker.autoTick?.map((t) => t.value)).toEqual([
      "SPACE",
      "GROUP_CHAT",
      "DIRECT_MESSAGE",
    ]);
  });
});

describe("teams rows", () => {
  const picker = pickerOf("teams", SPACE_ACTIONS);
  if (!picker) throw new Error("no teams picker");

  it("labels Teams chat types", () => {
    const rows = picker.rows({
      spaces: [
        space({ id: "1", space_type: "group" }),
        space({ id: "2", space_type: "meeting" }),
        space({ id: "3", space_type: "oneOnOne" }),
      ],
    });
    expect(rows?.map((r) => r.kind)).toEqual(["group", "meeting", "dm"]);
    expect(picker.autoTick?.map((t) => t.value)).toEqual([
      "group",
      "meeting",
      "oneOnOne",
    ]);
  });
});

describe("slack rows", () => {
  const picker = pickerOf("slack", [
    "list_installation_conversations",
    "save_conversation_selection",
    "set_auto_tick",
  ]);
  if (!picker) throw new Error("no slack picker");

  it("reads conversations into rows", () => {
    const rows = picker.rows({
      conversations: [
        {
          id: "C1",
          name: "general",
          kind: "public",
          external_shared: false,
          external_members: 0,
          members: 30,
          last_message_at: "2026-12-02T08:00:00.000Z",
          ticked: true,
          indexed: true,
        },
        {
          id: "C2",
          name: "shared-with-client",
          kind: "private",
          external_shared: true,
          external_members: 3,
          members: 8,
          last_message_at: null,
          ticked: false,
          indexed: true,
        },
        {
          id: "G1",
          name: "mpdm-a--b--c",
          kind: "mpim",
          external_shared: null,
          external_members: 0,
          members: 3,
          last_message_at: null,
          ticked: false,
          indexed: false,
        },
        {
          id: "D1",
          name: "A person",
          kind: "im",
          external_shared: null,
          external_members: 0,
          members: 2,
          last_message_at: null,
          ticked: false,
          indexed: false,
        },
      ],
    });
    expect(
      rows?.map((r) => [r.id, r.kind, r.ticked, r.indexedElsewhere]),
    ).toEqual([
      ["C1", "channel", true, false],
      ["C2", "private", false, true],
      ["G1", "group", false, false],
      ["D1", "dm", false, false],
    ]);
    expect(rows?.[0]?.lastActiveAt).toBe("2026-12-02T08:00:00.000Z");
    expect(rows?.[1]?.externalMembers).toBe(3);
  });

  it("saves conversation ids", () => {
    expect(picker.saveArguments(["C1", "D1"])).toEqual({
      conversation_ids: ["C1", "D1"],
    });
  });

  it("auto-ticks only the kinds the worker takes", () => {
    expect(picker.autoTick?.map((t) => t.value)).toEqual([
      "public",
      "private",
      "mpim",
    ]);
  });
});

describe("discord rows", () => {
  const picker = pickerOf("discord", [
    "list_bot_channels",
    "save_channel_selection",
  ]);
  if (!picker) throw new Error("no discord picker");

  it("flattens guilds into rows with their place", () => {
    const rows = picker.rows({
      guilds: [
        {
          id: "g1",
          name: "Community",
          icon_url: null,
          channels: [
            {
              id: "c1",
              name: "welcome",
              type: 0,
              category_name: "Info",
              readable: true,
              selected: true,
              primary: true,
              history_state: "done",
              history_error: null,
            },
            {
              id: "c2",
              name: "Lounge",
              type: 2,
              category_name: null,
              readable: false,
              selected: false,
              primary: false,
              history_state: null,
              history_error: null,
            },
          ],
        },
        { id: "g2", name: "Empty server", icon_url: null, channels: [] },
      ],
    });
    expect(rows).toEqual([
      {
        id: "c1",
        name: "welcome",
        kind: "channel",
        place: "Community · Info",
        ticked: true,
        indexedElsewhere: false,
        externalMembers: null,
        members: null,
        lastActiveAt: null,
        readable: true,
      },
      {
        id: "c2",
        name: "Lounge",
        kind: "voice",
        place: "Community",
        ticked: false,
        indexedElsewhere: false,
        externalMembers: null,
        members: null,
        lastActiveAt: null,
        readable: false,
      },
    ]);
  });

  it("returns null for an answer it doesn't understand", () => {
    expect(picker.rows({ channels: [] })).toBeNull();
  });

  it("saves channel ids and has no auto-tick or external filter", () => {
    expect(picker.saveArguments(["c1"])).toEqual({ channels: ["c1"] });
    expect(picker.autoTick).toBeNull();
    expect(picker.external).toBe(false);
  });
});

describe("jira rows", () => {
  const picker = pickerOf("jira", [
    "list_boards",
    "save_board_selection",
    "backfill_board",
    "disconnect",
  ]);

  it("lists boards with their project and type", () => {
    expect(picker?.refreshable).toBe(true);
    expect(
      picker?.rows({
        boards: [
          {
            id: "1",
            name: "Example board",
            type: "scrum",
            project_key: "EX",
            project_name: "Example",
            selected: true,
          },
          {
            id: "2",
            name: "Team board",
            type: "kanban",
            project_key: null,
            project_name: null,
            selected: false,
          },
        ],
        truncated: false,
      }),
    ).toEqual([
      {
        id: "1",
        name: "Example board",
        kind: null,
        place: "EX · Scrum",
        ticked: true,
        indexedElsewhere: false,
        externalMembers: null,
        members: null,
        lastActiveAt: null,
        readable: true,
      },
      {
        id: "2",
        name: "Team board",
        kind: null,
        place: "Kanban",
        ticked: false,
        indexedElsewhere: false,
        externalMembers: null,
        members: null,
        lastActiveAt: null,
        readable: true,
      },
    ]);
    expect(picker?.rows({ spaces: [] })).toBeNull();
  });

  it("saves the ticked boards once each and counts the backfills started", () => {
    expect(picker?.saveArguments(["1", "2", "1"])).toEqual({
      board_ids: ["1", "2"],
    });
    expect(
      picker?.backfills?.({
        selected: ["board:1", "board:2"],
        removed: 0,
        backfills: [{ conversation_id: "board:2", days: 90 }],
      }),
    ).toBe(1);
    expect(picker?.backfills?.({})).toBe(0);
  });
});

describe("the draft", () => {
  const row = (id: string, ticked: boolean): PickerRow => ({
    id,
    name: id,
    kind: "space",
    place: null,
    ticked,
    indexedElsewhere: false,
    externalMembers: 0,
    members: 0,
    lastActiveAt: null,
    readable: true,
  });
  const rows = [row("a", true), row("b", false), row("c", true)];

  it("ticks what the worker ticks, changed by the draft", () => {
    expect(tickedIds(rows, {})).toEqual(["a", "c"]);
    expect(tickedIds(rows, { b: true, c: false })).toEqual(["a", "b"]);
  });

  it("counts what saving starts and stops", () => {
    expect(changeSummary(rows, {})).toEqual({ added: 0, removed: 0 });
    expect(changeSummary(rows, { b: true, c: false })).toEqual({
      added: 1,
      removed: 1,
    });
    // A change back to what the worker has changes nothing.
    expect(changeSummary(rows, { a: true })).toEqual({ added: 0, removed: 0 });
    // A row no longer listed (after a refresh) isn't counted.
    expect(changeSummary(rows, { gone: true })).toEqual({
      added: 0,
      removed: 0,
    });
  });
});

describe("autoTickOf", () => {
  it("reads set_auto_tick's answer", () => {
    expect(autoTickOf({ auto_tick: ["SPACE"] })).toEqual(["SPACE"]);
    expect(autoTickOf({ auto_tick: [] })).toEqual([]);
    expect(autoTickOf({})).toBeNull();
  });
});

describe("pickerAccess", () => {
  const save = { save: "save_space_selection" };
  const listed = (ownerOnly: boolean) => [
    { name: "list_account_spaces", owner_only: false },
    { name: "save_space_selection", owner_only: ownerOnly },
  ];
  const owner = (you: boolean, name: string | null = "Account Owner") => ({
    email: "owner@example.com",
    name,
    you,
  });

  it("is anyone's with channels:manage when the save isn't owner-only", () => {
    expect(pickerAccess(save, listed(false), null)).toEqual({ kind: "shared" });
    expect(pickerAccess(save, listed(false), owner(false))).toEqual({
      kind: "shared",
    });
  });

  it("is the owner's when they are the caller", () => {
    expect(pickerAccess(save, listed(true), owner(true))).toEqual({
      kind: "owner",
    });
  });

  it("is locked for anyone else, naming the owner by name or email", () => {
    expect(pickerAccess(save, listed(true), owner(false))).toEqual({
      kind: "locked",
      owner: "Account Owner",
    });
    expect(pickerAccess(save, listed(true), owner(false, null))).toEqual({
      kind: "locked",
      owner: "owner@example.com",
    });
  });

  it("is locked for everyone while the owner isn't known", () => {
    expect(pickerAccess(save, listed(true), null)).toEqual({
      kind: "locked",
      owner: null,
    });
  });
});
