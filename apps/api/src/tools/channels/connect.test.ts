import { describe, expect, test } from "bun:test";
import {
  connectAdapter,
  type WorkerCall,
  whatsappConnect,
  whatsappPhone,
  whatsappStatusOf,
} from "./connect";

const QR = "data:image/png;base64,AAAA";

const pairing = (over: Record<string, unknown> = {}) => ({
  state: "qr",
  qr_data_url: QR,
  code_live: false,
  message: null,
  duplicate: null,
  ...over,
});

const group = (jid: string, over: Record<string, unknown> = {}) => ({
  jid,
  subject: `Group ${jid}`,
  size: 3,
  blocked: null,
  selected: false,
  others: [{ account: "n_other", owner: "someone@example.com" }],
  last: null,
  mine: null,
  ...over,
});

/** A worker that answers each tool from a table and records what it got. */
function worker(answers: Record<string, unknown | (() => unknown)>) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const call: WorkerCall = async (tool, args) => {
    calls.push({ tool, args });
    if (!(tool in answers)) throw new Error(`unexpected tool ${tool}`);
    const answer = answers[tool];
    return typeof answer === "function" ? answer() : answer;
  };
  return { call, calls };
}

describe("whatsappPhone", () => {
  test("keeps the digits of a number written with punctuation", () => {
    expect(whatsappPhone("+55 (11) 99999-9999")).toBe("5511999999999");
  });

  test("refuses what isn't a full international number", () => {
    for (const bad of [
      "",
      "12345",
      "011999999999",
      "+55 11 9999x",
      "1".repeat(16),
    ]) {
      expect(() => whatsappPhone(bad)).toThrow("Invalid phone");
    }
  });
});

describe("whatsappStatusOf", () => {
  test("maps the worker's pairing states", () => {
    const of = (state: string) =>
      whatsappStatusOf(pairing({ state }) as never).state;
    expect(of("starting")).toBe("starting");
    expect(of("qr")).toBe("pairing");
    expect(of("connected")).toBe("connected");
    for (const state of ["duplicate", "mismatch", "gone"] as const) {
      expect(whatsappStatusOf(pairing({ state }) as never)).toMatchObject({
        state: "failed",
        reason: state,
        qr_data_url: null,
      });
    }
  });

  test("shows a QR only when it is a PNG data URL", () => {
    expect(whatsappStatusOf(pairing() as never).qr_data_url).toBe(QR);
    expect(
      whatsappStatusOf(
        pairing({ qr_data_url: "https://example.com/qr.png" }) as never,
      ).qr_data_url,
    ).toBeNull();
  });
});

describe("whatsappConnect", () => {
  test("start pairs as an indexer and asks a code for the phone", async () => {
    const { call, calls } = worker({
      start_pairing: { id: "n_abc123", reused: false },
      get_pairing: pairing(),
      request_pairing_code: { code: "ABCD1234" },
    });
    expect(await whatsappConnect.start(call, "5511999999999")).toEqual({
      account: "n_abc123",
      status: {
        state: "pairing",
        reason: null,
        qr_data_url: QR,
        code: "ABCD1234",
        code_error: null,
        message: null,
      },
    });
    expect(calls).toEqual([
      { tool: "start_pairing", args: { kind: "indexer" } },
      { tool: "get_pairing", args: { account: "n_abc123" } },
      {
        tool: "request_pairing_code",
        args: { account: "n_abc123", phone: "5511999999999" },
      },
    ]);
  });

  test("start asks a new code for a resumed pairing whose code still works", async () => {
    const { call, calls } = worker({
      start_pairing: { id: "n_abc123", reused: true },
      get_pairing: pairing({ code_live: true }),
      request_pairing_code: { code: "WXYZ5678" },
    });
    const { status } = await whatsappConnect.start(call, "5511999999999");
    expect(status.code).toBe("WXYZ5678");
    expect(calls.map((c) => c.tool)).toContain("request_pairing_code");
  });

  test("start asks no code while the number's container is starting", async () => {
    const { call, calls } = worker({
      start_pairing: { id: "n_abc123", reused: false },
      get_pairing: pairing({
        state: "starting",
        qr_data_url: null,
        message: "Starting the number's WhatsApp…",
      }),
    });
    const { status } = await whatsappConnect.start(call, "5511999999999");
    expect(status).toMatchObject({
      state: "starting",
      code: null,
      message: "Starting the number's WhatsApp…",
    });
    expect(calls.map((c) => c.tool)).toEqual(["start_pairing", "get_pairing"]);
  });

  test("status leaves a live code alone and replaces a dead one", async () => {
    const live = worker({ get_pairing: pairing({ code_live: true }) });
    expect(
      (await whatsappConnect.status(live.call, "n_abc123", "5511999999999"))
        .code,
    ).toBeNull();
    expect(live.calls.map((c) => c.tool)).toEqual(["get_pairing"]);

    const dead = worker({
      get_pairing: pairing(),
      request_pairing_code: { code: "ABCD1234" },
    });
    expect(
      (await whatsappConnect.status(dead.call, "n_abc123", "5511999999999"))
        .code,
    ).toBe("ABCD1234");
  });

  test("a code the worker can't make leaves the QR usable", async () => {
    const { call } = worker({
      get_pairing: pairing(),
      request_pairing_code: () => {
        throw new Error(
          "Invalid phone: use country code + area code + number.",
        );
      },
    });
    expect(
      await whatsappConnect.status(call, "n_abc123", "5511999999999"),
    ).toMatchObject({
      state: "pairing",
      qr_data_url: QR,
      code: null,
      code_error: "Invalid phone: use country code + area code + number.",
    });
  });

  test("an answer in another shape is refused, not guessed at", async () => {
    const { call } = worker({ get_pairing: { state: "linked" } });
    await expect(
      whatsappConnect.status(call, "n_abc123", "5511999999999"),
    ).rejects.toThrow("'get_pairing' answer wasn't understood");
  });

  test("targets come newest first, without who else indexes them", async () => {
    const { call, calls } = worker({
      list_number_groups: {
        groups: [
          group("1@g.us"),
          group("2@g.us", { last: 1_700_000_000_000, selected: true }),
          group("3@g.us", { blocked: { by: "someone", mine: false } }),
        ],
      },
    });
    expect(await whatsappConnect.targets(call, "n_abc123")).toEqual([
      {
        id: "2@g.us",
        name: "Group 2@g.us",
        size: 3,
        selected: true,
        blocked: false,
        last_activity_at: new Date(1_700_000_000_000).toISOString(),
      },
      {
        id: "1@g.us",
        name: "Group 1@g.us",
        size: 3,
        selected: false,
        blocked: false,
        last_activity_at: null,
      },
      {
        id: "3@g.us",
        name: "Group 3@g.us",
        size: 3,
        selected: false,
        blocked: true,
        last_activity_at: null,
      },
    ]);
    expect(calls).toEqual([
      { tool: "list_number_groups", args: { account: "n_abc123" } },
    ]);
  });

  test("select saves every pickable group, ticked or not, and finishes", async () => {
    const { call, calls } = worker({
      list_number_groups: {
        groups: [
          group("1@g.us"),
          group("2@g.us", { selected: true }),
          group("3@g.us", { blocked: { by: "someone", mine: false } }),
        ],
      },
      save_selection: { saved: 2, spool_remaining: null },
    });
    expect(await whatsappConnect.select(call, "n_abc123", ["1@g.us"])).toEqual({
      saved: 2,
    });
    expect(calls.at(-1)).toEqual({
      tool: "save_selection",
      args: {
        account: "n_abc123",
        groups: [
          { jid: "1@g.us", selected: true },
          { jid: "2@g.us", selected: false },
        ],
        finish: true,
      },
    });
  });

  test("select refuses a group the number isn't in, or a blocked one", async () => {
    for (const id of ["9@g.us", "3@g.us"]) {
      const { call, calls } = worker({
        list_number_groups: {
          groups: [
            group("1@g.us"),
            group("3@g.us", { blocked: { by: "someone", mine: false } }),
          ],
        },
      });
      await expect(
        whatsappConnect.select(call, "n_abc123", ["1@g.us", id]),
      ).rejects.toThrow("isn't one this number can bring in");
      expect(calls.map((c) => c.tool)).toEqual(["list_number_groups"]);
    }
  });
});

describe("connectAdapter", () => {
  test("knows WhatsApp and refuses the rest", () => {
    expect(connectAdapter("whatsapp")).toBe(whatsappConnect);
    expect(() => connectAdapter("discord")).toThrow("can't be connected");
    expect(() => connectAdapter("constructor")).toThrow("can't be connected");
  });
});
