import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import {
  createTurnAnswerTap,
  refuseNotifyUrl,
  sendRunNotify,
  signRunNotify,
  whileWorking,
} from "./run-notify";
import { StreamRequestSchema } from "./schemas";

const SECRET = "s".repeat(32);
const PAYLOAD = {
  thread_id: "thrd_example",
  message_id: "msg_example",
  status: "completed" as const,
  org: "org_example",
};
const allowAll = async () => null;

describe("signRunNotify", () => {
  it("is the HMAC-SHA256 of '<timestamp>.<body>' in hex", () => {
    const body = JSON.stringify(PAYLOAD);
    const expected = createHmac("sha256", SECRET)
      .update(`1700000000.${body}`)
      .digest("hex");
    expect(signRunNotify(SECRET, "1700000000", body)).toBe(expected);
    // The timestamp is signed: another one gives another signature.
    expect(signRunNotify(SECRET, "1700000001", body)).not.toBe(expected);
    expect(signRunNotify(`${SECRET}x`, "1700000000", body)).not.toBe(expected);
  });
});

describe("refuseNotifyUrl", () => {
  it("refuses anything but a public https URL", async () => {
    for (const url of [
      "not a url",
      "http://hooks.example.com/run-done",
      "ftp://hooks.example.com/run-done",
      "https://user:pass@hooks.example.com/run-done",
      "https://localhost/run-done",
      "https://127.0.0.1/run-done",
      "https://10.1.2.3/run-done",
      "https://192.168.0.10/run-done",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/run-done",
      "https://[fe80::1]/run-done",
      "https://metadata.google.internal/run-done",
    ]) {
      expect(await refuseNotifyUrl(url)).not.toBeNull();
    }
  });

  it("passes a public https URL to the DNS guard", async () => {
    const seen: string[] = [];
    const guard = async (url: string) => {
      seen.push(url);
      return null;
    };
    expect(
      await refuseNotifyUrl("https://hooks.example.com/run-done", guard),
    ).toBeNull();
    expect(seen).toEqual(["https://hooks.example.com/run-done"]);
    expect(
      await refuseNotifyUrl(
        "https://rebound.example.com/",
        async () => "URLs targeting private networks are not allowed",
      ),
    ).not.toBeNull();
  });
});

describe("StreamRequestSchema notify", () => {
  const base = {
    messages: [
      { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
    ],
    agent: { id: "agent-1" },
  };
  it("accepts a url and a bounded secret, nothing else", () => {
    const ok = (notify: unknown) =>
      StreamRequestSchema.safeParse({ ...base, notify }).success;
    expect(ok({ url: "https://hooks.example.com/x", secret: SECRET })).toBe(
      true,
    );
    expect(ok({ url: "https://hooks.example.com/x", secret: "short" })).toBe(
      false,
    );
    expect(
      ok({ url: "https://hooks.example.com/x", secret: "s".repeat(257) }),
    ).toBe(false);
    expect(ok({ url: "https://hooks.example.com/x" })).toBe(false);
    expect(
      ok({ url: "https://hooks.example.com/x", secret: SECRET, extra: 1 }),
    ).toBe(false);
    expect(StreamRequestSchema.safeParse(base).success).toBe(true);
  });
});

describe("sendRunNotify", () => {
  // A real receiver on loopback. The sender only takes https URLs, so the
  // transport sends the https URL's path to it over http.
  let server: ReturnType<typeof Bun.serve>;
  let answers: number[] = [];
  const received: { headers: Headers; body: string }[] = [];
  const toLocal = (url: string | URL, init?: RequestInit) =>
    fetch(new URL(new URL(url).pathname, server.url), init);

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        received.push({ headers: req.headers, body: await req.text() });
        const status = answers.shift() ?? 204;
        return status === 302
          ? new Response(null, {
              status,
              headers: { location: "http://169.254.169.254/" },
            })
          : new Response(null, { status });
      },
    });
  });
  afterAll(() => server.stop(true));

  const send = () =>
    sendRunNotify(
      { url: "https://hooks.example.com/run-done", secret: SECRET },
      PAYLOAD,
      {
        fetch: toLocal,
        guard: allowAll,
        now: () => 1_700_000_000_000,
        minTimeoutMs: 1,
      },
    );

  it("POSTs the ids and status, signed with the timestamp", async () => {
    received.length = 0;
    answers = [204];
    await send();
    expect(received).toHaveLength(1);
    const [{ headers, body }] = received as [(typeof received)[number]];
    expect(JSON.parse(body)).toEqual(PAYLOAD);
    expect(headers.get("x-studio-timestamp")).toBe("1700000000");
    expect(headers.get("x-studio-signature")).toBe(
      `sha256=${createHmac("sha256", SECRET).update(`1700000000.${body}`).digest("hex")}`,
    );
    expect(body).not.toContain(SECRET);
  });

  it("retries 5xx and 429, then stops", async () => {
    received.length = 0;
    answers = [503, 429, 204];
    await send();
    expect(received).toHaveLength(3);

    received.length = 0;
    answers = [500, 500, 500, 500, 500];
    await expect(send()).rejects.toThrow();
    expect(received).toHaveLength(4);
  });

  it("does not retry a 4xx nor follow a redirect", async () => {
    received.length = 0;
    answers = [401];
    await expect(send()).rejects.toThrow();
    expect(received).toHaveLength(1);

    received.length = 0;
    answers = [302];
    await expect(send()).rejects.toThrow();
    expect(received).toHaveLength(1);
  });

  it("refuses a URL the guard refuses, without sending", async () => {
    received.length = 0;
    await expect(
      sendRunNotify(
        { url: "http://hooks.example.com/run-done", secret: SECRET },
        PAYLOAD,
        {
          fetch: toLocal,
          guard: allowAll,
        },
      ),
    ).rejects.toThrow();
    await expect(
      sendRunNotify(
        { url: "https://hooks.example.com/run-done", secret: SECRET },
        PAYLOAD,
        {
          fetch: toLocal,
          guard: async () => "private",
        },
      ),
    ).rejects.toThrow();
    expect(received).toHaveLength(0);
  });
});

describe("createTurnAnswerTap", () => {
  const text = (id: string, ...deltas: string[]) => [
    { type: "text-start", id },
    ...deltas.map((delta) => ({ type: "text-delta", id, delta })),
    { type: "text-end", id },
  ];
  it("a turn's answer is what it wrote after its last tool call, said at the turn's end only", () => {
    const answers: string[] = [];
    const tap = createTurnAnswerTap((t) => answers.push(t));
    for (const chunk of [
      { type: "start" },
      ...text("t1", "Looking at ", "the build"),
      { type: "tool-input-start", id: "c1" },
      { type: "tool-output-available", id: "c1" },
      ...text("t2", "Vou acompanhar o deploy."),
      { type: "reasoning-start", id: "r1" },
      ...text("t3", "Te aviso quando subir."),
      { type: "data-turn-end" },
      // The next turn: nothing written, then the run's last answer, which
      // the run's end says.
      { type: "data-turn-end" },
      ...text("t4", "Está no ar."),
      { type: "finish" },
    ])
      tap(chunk);
    expect(answers).toEqual([
      "Vou acompanhar o deploy.\nTe aviso quando subir.",
    ]);
  });

  it("what it wrote right after reading a live message is said before it goes on, and only that", () => {
    const answers: (string | undefined)[][] = [];
    const tap = createTurnAnswerTap((...answer) => answers.push(answer));
    const read = { type: "data-live-message", data: { messageId: "m1" } };
    const call = { type: "tool-input-start", id: "c1" };
    const output = { type: "tool-output-available", id: "c1" };
    for (const chunk of [
      ...text("t1", "Vou gerar o banner."),
      call,
      read,
      // An earlier call's output, after the message was read.
      output,
      ...text("t2", "Sim, dá para trocar a cor."),
      call,
      output,
      ...text("t3", "Agora o rodapé."),
      call,
      read,
      // Nothing written before the next call: no answer to say.
      call,
      ...text("t4", "Quase lá."),
      call,
      read,
      ...text("t5", "O banner fica pronto já."),
      { type: "data-turn-end" },
      ...text("t6", "Pronto."),
      { type: "finish" },
    ])
      tap(chunk);
    expect(answers).toEqual([
      ["Sim, dá para trocar a cor.", "m1"],
      ["O banner fica pronto já.", undefined, "m1"],
    ]);
  });
});

describe("whileWorking", () => {
  it("tells at once and on its clock with nothing streamed, and stops when the run does", async () => {
    const run = new AbortController();
    let told = 0;
    const three = Promise.withResolvers<void>();
    const done = whileWorking(
      () => {
        told += 1;
        if (told === 3) three.resolve();
        throw new Error("a failed one doesn't stop the next");
      },
      run.signal,
      1,
    );
    expect(told).toBe(1);
    await three.promise;
    run.abort();
    await done;
    const atEnd = told;
    await new Promise((r) => setTimeout(r, 10));
    expect(told).toBe(atEnd);
  });
});
