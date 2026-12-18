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
    ["a plain answer", [text("São 12 pedidos.")], "São 12 pedidos."],
    [
      "only what comes after the last tool call",
      [text("Vou ver."), work, text("São 12."), text("Quer a lista?")],
      "São 12.\nQuer a lista?",
    ],
    ["the quiet marker", [text("[sem-dados] fora do ar")], null],
    ["the quiet marker in capitals", [work, text("  [SEM-DADOS]")], null],
    [
      "an answer, without the note for the team under it",
      [text("São 12.\n[sem-dados] faltou o frete")],
      "São 12.",
    ],
    [
      "an answer sent by the turn itself, then a remark on it",
      [work, send({ text: "São 12 pedidos hoje." }), text("Respondi.")],
      null,
    ],
    [
      "an answer sent by the turn itself, then nothing",
      [send({ text: "São 12 pedidos hoje." })],
      null,
    ],
    [
      "a note, the work, then a shorter answer",
      [
        send({ text: "Vou conferir no sistema, já volto." }),
        work,
        text("São 12."),
      ],
      "São 12.",
    ],
    [
      "a note and the work in one command, then a shorter answer",
      [
        bash(
          `decocms tools call CHANNELS_ACTION_SEND -d '{"text":"Vou conferir no sistema, já volto."}' && bun run build`,
        ),
        text("São 12."),
      ],
      "São 12.",
    ],
    [
      "a note, then straight a longer answer",
      [send({ text: "Já vejo." }), text("São 12 pedidos desde ontem.")],
      "São 12 pedidos desde ontem.",
    ],
    [
      "choices the turn sent itself, then more work and a remark",
      [
        send({ text: "Qual?\n[opção] A\n[opção] B" }),
        work,
        text("Perguntei ao founder qual ele prefere."),
      ],
      null,
    ],
    [
      "buttons of its own, after a longer message",
      [
        send({ text: "Aqui está tudo o que mudou no site hoje." }),
        text("Publico?\n[opção] Sim\n[opção] Não"),
      ],
      "Publico?\n[opção] Sim\n[opção] Não",
    ],
    [
      "an image, then its answer",
      [
        send({ text: "Sua nova vitrine, com o banner.", image_path: "/a.png" }),
        text("Publico?"),
      ],
      "Publico?",
    ],
    [
      "a refused send, then the answer",
      [send({ text: "São 12 pedidos hoje." }, "output-error"), text("São 12.")],
      "São 12.",
    ],
    [
      "a send to another chat, then the answer",
      [send({ group_jid: "group-1", text: "São 12 pedidos." }), text("Feito.")],
      "Feito.",
    ],
    [
      "only the message not sent yet",
      [
        send({ text: "Mudei o banner da *home*." }),
        work,
        text("Mudei o banner da home.\n---\nQuer ver?"),
      ],
      "Quer ver?",
    ],
    [
      "nothing it sent inside a command",
      [
        bash(
          `decocms tools call CHANNELS_ACTION_SEND -d '{"text":"Mudei o banner.\\nQuer ver agora?"}'`,
        ),
        text("Mudei o banner.\nQuer ver agora?"),
      ],
      null,
    ],
    [
      "a short answer whose letters are inside a longer message",
      [send({ text: "Simples: já confiro." }), work, text("Sim")],
      "Sim",
    ],
    [
      "a choice it stopped on",
      [
        text("Olhei."),
        work,
        text("Achei duas."),
        ask({ prompt: "Qual?", type: "choice", options: ["A", "B"] }),
      ],
      "Achei duas.\n\nQual?\n[opção] A\n[opção] B",
    ],
    [
      "a confirmation it stopped on",
      [ask({ prompt: "Publico?", type: "confirm" })],
      "Publico?\n[opção] Sim\n[opção] Não",
    ],
    [
      "an open question it stopped on",
      [ask({ prompt: "Qual o nome da loja?", type: "text" })],
      "Qual o nome da loja?",
    ],
    [
      "a question already answered is not asked again",
      [
        ask({ prompt: "Publico?", type: "confirm" }, "output-available"),
        text("Publicado."),
      ],
      "Publicado.",
    ],
    [
      "the last thing it wrote, when it ends on a tool call",
      [text("Salvei a sua ficha."), work],
      "Salvei a sua ficha.",
    ],
    ["the failure notice, when nothing was said", [work], DM_RUN_FAILED_TEXT],
    ["the failure notice, for an empty turn", [], DM_RUN_FAILED_TEXT],
    [
      "nothing, when it only sent something",
      [send({ text: "Olha", image_path: "/a.png" }), work],
      null,
    ],
  ];
  for (const [name, parts, expected] of cases) {
    test(name, () => expect(dmAnswerOf(parts, CHAT)).toBe(expected));
  }

  test("what Studio sent while the run went on is not sent again", () => {
    const said = ["Estou gerando o banner agora."];
    const before = text("Estou gerando o banner agora.");
    expect(dmAnswerOf([before, text("Pronto.")], CHAT, said)).toBe("Pronto.");
    expect(dmAnswerOf([before], CHAT, said)).toBeNull();
    expect(dmAnswerOf([before, work], CHAT, said)).toBeNull();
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
    expect(now).toStartWith("Antes. Your final text is your answer:");
    expect(now).toEndWith(" For an image, depois.");
    expect(now).not.toContain("reaches nobody");
    expect(withFinalTextAnswer(now, "chan_v", CHAT)).toBe(now);
    expect(withFinalTextAnswer("Responda curto.", "chan_v", CHAT)).toBe(
      "Responda curto.",
    );
  });
});
