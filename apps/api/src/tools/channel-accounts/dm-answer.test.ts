import { describe, expect, test } from "bun:test";
import { channelSends, dmAnswerOf, turnParts } from "./dm-answer";
import { DM_RUN_FAILED_TEXT, withFinalTextAnswer } from "./dm-channel";

const CHAT = "5511999990000@s.whatsapp.net";

const text = (value: string) => ({ type: "text", text: value });
const bash = (command: string, state = "output-available") => ({
  type: "tool-bash",
  state,
  input: { command },
});
const send = (args: Record<string, unknown>, state = "output-available") => ({
  type: "tool-CHANNELS_ACTION_SEND",
  state,
  input: {
    connection_id: "chan_v",
    tool: "send_message",
    arguments: { group_jid: CHAT, ...args },
  },
});
const ask = (input: Record<string, unknown>, state = "input-available") => ({
  type: "tool-user_ask",
  state,
  input,
});
const work = bash("bun run build");

describe("dmAnswerOf", () => {
  const cases: [string, Parameters<typeof dmAnswerOf>[0], string | null][] = [
    ["the final text", [text("São 12 pedidos.")], "São 12 pedidos."],
    [
      "only what comes after the last tool call",
      [text("Vou ver."), work, text("São 12."), text("Quer a lista?")],
      "São 12.\nQuer a lista?",
    ],
    [
      "the final text, whatever longer message or choices the turn sent",
      [
        send({ text: "Vou conferir no sistema.\n[opção] Ok\n[opção] Pare" }),
        text("São 12."),
      ],
      "São 12.",
    ],
    [
      "the final text, though a command sent the same words",
      [
        bash(`decocms tools call CHANNELS_ACTION_SEND -d '{"text":"São 12."}'`),
        text("São 12."),
      ],
      "São 12.",
    ],
    [
      "the final text, though part of it was sent",
      [send({ text: "São 12." }), text("São 12. Quer a lista?")],
      "São 12. Quer a lista?",
    ],
    [
      "nothing, when the turn sent that very text",
      [
        send({ text: "São 12.\n\nQuer a lista?" }),
        work,
        text(" São 12.\nQuer  a lista? "),
      ],
      null,
    ],
    [
      "the final text, when its own send was refused",
      [send({ text: "São 12." }, "output-error"), text("São 12.")],
      "São 12.",
    ],
    [
      "the final text, when it was sent to another chat",
      [send({ group_jid: "group-1", text: "São 12." }), text("São 12.")],
      "São 12.",
    ],
    ["nothing for the quiet marker", [text("[sem-dados] fora do ar")], null],
    [
      "nothing for the quiet marker, not an earlier text",
      [text("Vou ver."), work, text("[SEM-DADOS]")],
      null,
    ],
    [
      "the text before the quiet marker, never what follows",
      [text("São 12. [sem-dados] faltou o frete\ne o estoque")],
      "São 12.",
    ],
    [
      "the question it stopped on, after its text",
      [
        text("Olhei."),
        work,
        text("Achei duas."),
        ask({ prompt: "Qual?", type: "choice", options: ["A", "B"] }),
      ],
      "Achei duas.\n\nQual?\n[opção] A\n[opção] B",
    ],
    [
      "the question alone, not a text from before the work",
      [text("Olhei."), work, ask({ prompt: "Publico?", type: "confirm" })],
      "Publico?\n[opção] Sim\n[opção] Não",
    ],
    [
      "an open question",
      [ask({ prompt: "Qual o nome da loja?", type: "text" })],
      "Qual o nome da loja?",
    ],
    [
      "nothing, when the turn sent that very question",
      [
        send({ text: "Publico?\n[opção] Sim\n[opção] Não" }),
        ask({ prompt: "Publico?", type: "confirm" }),
      ],
      null,
    ],
    [
      "not a question that was answered",
      [
        ask({ prompt: "Publico?", type: "confirm" }, "output-available"),
        text("Publicado."),
      ],
      "Publicado.",
    ],
    [
      "the last text it wrote, when it ends on a tool call",
      [text("Vou ver."), work, text("Salvei a ficha."), work],
      "Salvei a ficha.",
    ],
    [
      "nothing, when it wrote nothing but sent an image",
      [send({ text: "Olha", image_path: "/a.png" }), work],
      null,
    ],
    [
      "nothing, when it wrote nothing but used another founder tool",
      [
        {
          ...work,
          type: "tool-CHANNELS_ACTION_SEND",
          input: { tool: "daily_ready", arguments: { chat: CHAT } },
        },
      ],
      null,
    ],
    [
      "nothing, when it ends on an image sent after its note",
      [
        text("Vou gerar o banner."),
        work,
        send({ text: "Olha", image_path: "/a.png" }),
        work,
      ],
      null,
    ],
    [
      "nothing, when that image went from inside a larger command",
      [
        text("Vou gerar o banner."),
        bash(
          `cp /tmp/a.png "$HOME/a.png" && decocms tools call CHANNELS_ACTION_SEND --org example -d '{"tool":"send_message","arguments":{"group_jid":"${CHAT}","image_path":"/a.png"}}'`,
        ),
      ],
      null,
    ],
    [
      "the last text it wrote, when only a reaction or a refused send came after",
      [
        text("Salvei a ficha."),
        {
          ...work,
          type: "tool-CHANNELS_ACTION_SEND",
          input: {
            tool: "react_message",
            arguments: { chat: CHAT, emoji: "ok" },
          },
        },
        send({ image_path: "/a.png" }, "output-error"),
      ],
      "Salvei a ficha.",
    ],
    [
      "nothing, when it wrote nothing but sent from inside a larger command",
      [
        bash(
          `cat > /tmp/m.json <<'EOF'\n{"tool":"send_message","arguments":{"group_jid":"${CHAT}","text":"São 12."}}\nEOF\ndecocms tools call CHANNELS_ACTION_SEND --org example -d @/tmp/m.json`,
        ),
      ],
      null,
    ],
    [
      "the failure notice, when such a command failed, or went elsewhere",
      [
        bash(
          `decocms tools call CHANNELS_ACTION_SEND -d '{"group_jid":"${CHAT}"}' | jq .`,
          "output-error",
        ),
        bash(
          `decocms tools call CHANNELS_ACTION_SEND -d '{"group_jid":"group-1"}' | jq .`,
        ),
        bash(`grep CHANNELS_ACTION_SEND notes.md; echo ${CHAT}`),
      ],
      DM_RUN_FAILED_TEXT,
    ],
    ["the failure notice, when it did neither", [work], DM_RUN_FAILED_TEXT],
    ["the failure notice, for an empty turn", [], DM_RUN_FAILED_TEXT],
  ];
  for (const [name, parts, expected] of cases) {
    test(name, () => expect(dmAnswerOf(parts, CHAT)).toBe(expected));
  }

  test("what Studio sent while the run went on is not sent again", () => {
    const said = ["Estou gerando o banner."];
    const before = text("Estou gerando o banner.");
    expect(dmAnswerOf([before, text("Pronto.")], CHAT, said)).toBe("Pronto.");
    expect(dmAnswerOf([before], CHAT, said)).toBeNull();
    expect(dmAnswerOf([before, work], CHAT, said)).toBeNull();
  });

  test("an answer to a message that joined is left out only when it is the whole text again", () => {
    const joined = ["Sim."];
    const sim = text("Sim.");
    const read = { type: "data-live-message", data: { messageId: "chmsg-c" } };
    const of = (...parts: Parameters<typeof dmAnswerOf>[0]) =>
      dmAnswerOf(parts, CHAT, [], joined);
    expect(of(sim, work, text("Publiquei. Sim. Está no ar."))).toBe(
      "Publiquei. Sim. Está no ar.",
    );
    expect(of(sim, work)).toBeNull();
    expect(of(sim, work, sim)).toBeNull();
    // Another message joined since, and this is its answer.
    expect(of(sim, work, read, sim)).toBe("Sim.");
  });

  test("a text the run wrote twice in a row is sent once", () => {
    const read = { type: "data-live-message", data: { messageId: "chmsg-c" } };
    const done = text("Terminei.");
    expect(
      dmAnswerOf([work, read, done, done], CHAT, ["Terminei."]),
    ).toBeNull();
    expect(dmAnswerOf([work, done, done], CHAT)).toBe("Terminei.");
    expect(dmAnswerOf([work, done, read, done], CHAT, ["Terminei."])).toBe(
      "Terminei.",
    );
  });
});

describe("turnParts", () => {
  const message = (
    id: string,
    role: string,
    value: string,
    metadata?: unknown,
  ) => ({ id, role, parts: [text(value)], metadata });

  test("takes the turn's own messages, one that joined the run included", () => {
    expect(
      turnParts(
        [
          message("chmsg-a", "user", "oi"),
          message("a-1", "assistant", "antes"),
          message("chmsg-b", "user", "e agora?"),
          message("b-1", "assistant", "um"),
          message("joined", "user", "mais isso", { liveRunId: "run" }),
          message("b-2", "assistant", "dois"),
          message("error-1", "assistant", "Error: stream closed"),
          message("chmsg-c", "user", "depois"),
          message("c-1", "assistant", "três"),
        ],
        "chmsg-b",
        "error-1",
      ),
    ).toEqual([text("um"), text("dois")]);
    expect(turnParts([], "chmsg-b", "error-1")).toBeNull();
  });
});

describe("channelSends", () => {
  test("cuts a long answer between paragraphs, lines or words, losing nothing", () => {
    expect(channelSends("curta", 10)).toEqual(["curta"]);
    expect(channelSends("  ", 10)).toEqual([]);
    expect(channelSends("aaaa bbb\n\ncccc", 10)).toEqual(["aaaa bbb", "cccc"]);
    expect(channelSends("aaaaaaa bbbbbbb", 10)).toEqual(["aaaaaaa", "bbbbbbb"]);
    expect(channelSends("a".repeat(25), 10).map((s) => s.length)).toEqual([
      10, 10, 5,
    ]);
    const long = Array.from({ length: 900 }, (_, i) => `palavra${i}`).join(" ");
    const sends = channelSends(long);
    expect(sends.every((s) => s.length <= 4_000)).toBe(true);
    expect(sends.join(" ")).toBe(long);
  });
});

describe("withFinalTextAnswer", () => {
  const stored = `Antes. Your final text reaches nobody here (unlike what the instructions may say of the bot passing it on): every answer is sent with CHANNELS_ACTION_SEND {"connection_id": "chan_v", "tool": "send_message", "arguments": {"group_jid": "${CHAT}", "text": …}}. For an image, depois.`;

  test("replaces the old sentence only, keeping what a person wrote", () => {
    const now = withFinalTextAnswer(stored, "chan_v", CHAT);
    expect(now).toStartWith(
      "Antes. Your final text is what the founder receives:",
    );
    expect(now).toEndWith(" For an image, depois.");
    expect(now).not.toContain("reaches nobody");
    expect(withFinalTextAnswer(now, "chan_v", CHAT)).toBe(now);
    expect(withFinalTextAnswer("Responda curto.", "chan_v", CHAT)).toBe(
      "Responda curto.",
    );
  });
});
