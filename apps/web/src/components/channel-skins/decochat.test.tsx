import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { describe, expect, mock, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { en } from "@/i18n/en/index.ts";
import { agentProvider, plainQuote } from "./decochat.tsx";
import { ChatView, type ChatMessage, skinOf } from "./index.tsx";
import { ChatText } from "./text.tsx";

const draw = (messages: ChatMessage[], onThread?: (m: ChatMessage) => void) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatView skin="chat" messages={messages} onThread={onThread} />
    </QueryClientProvider>,
  );

const at = (minutes: number) =>
  new Date(Date.UTC(2026, 11, 1, 10, minutes)).toISOString();

const ana = { id: "u_ana", name: "Ana Example" };

describe("skinOf", () => {
  test("deco.chat wears its own skin", () => {
    expect(skinOf("chat")).toBe("chat");
  });
});

describe("agentProvider", () => {
  test("tells the agent from its name, Claude when unknown", () => {
    expect(agentProvider("codex-1")).toBe("codex");
    expect(agentProvider("gemini-2")).toBe("gemini");
    expect(agentProvider("claude-3")).toBe("claude");
    expect(agentProvider("helper")).toBe("claude");
  });
});

describe("plainQuote", () => {
  test("cuts a quoted line to plain text, without markdown marks, fast", () => {
    expect(
      plainQuote(
        "**Open this week**\n- Checkout copy\n- Fix the `invoice_total`",
      ),
    ).toBe("Open this week - Checkout copy - Fix the invoice_total");
    // Guards against a regex or loop that goes quadratic on a line padded with
    // blank lines (that froze the tab). The linear version takes a few ms here
    // and a quadratic one takes seconds even on a fast machine, so the ceiling
    // is generous: loaded CI runners have taken ~700ms on the linear version.
    const started = performance.now();
    plainQuote(`x${"\n".repeat(100_000)}x`);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe("deco.chat skin", () => {
  test("a run of one person's lines shows the name once", () => {
    const view = draw([
      { id: "1", ts: at(0), author: ana, text: "first" },
      { id: "2", ts: at(1), author: ana, text: "second" },
    ]);
    expect(view.getAllByText("Ana Example")).toHaveLength(1);
    expect(view.getByText("second")).toBeInTheDocument();
  });

  test("an agent's line has its provider's tile and coloured name; a bot is tagged", () => {
    const view = draw([
      {
        id: "1",
        ts: at(0),
        author: { id: "a_1", name: "codex-1", agent: true },
        text: "done",
      },
      {
        id: "2",
        ts: at(1),
        author: { id: "a_2", name: "Example bot", bot: true },
        text: "hello",
      },
    ]);
    const row = view.container.querySelector('[data-message-id="1"]');
    expect(row).toHaveAttribute("data-agent", "codex");
    expect(row?.textContent).toContain("◎");
    expect(view.getByText("codex-1")).toHaveClass("sk-ch-agent-name");
    expect(view.getByText("BOT")).toBeInTheDocument();
  });

  test("a reply starts its own group, with the quoted author and line above", () => {
    const view = draw([
      { id: "1", ts: at(0), author: ana, text: "can you look?" },
      {
        id: "2",
        ts: at(1),
        author: ana,
        text: "the second one",
        reply: { author: "Bruno Example", text: "which one?" },
      },
    ]);
    expect(view.getAllByText("Ana Example")).toHaveLength(2);
    expect(view.getByText("@Bruno Example")).toBeInTheDocument();
    expect(view.getByText("which one?")).toBeInTheDocument();
    // deco.chat's clock: 24 hours.
    for (const time of view.container.querySelectorAll("time"))
      expect(time.textContent).toMatch(/^\d{2}:\d{2}$/);
  });

  test("a thread is a card with its replies, and opens the thread", () => {
    const onThread = mock(() => {});
    const view = draw(
      [
        {
          id: "thread:thread:t1",
          ts: at(5),
          author: null,
          stub: true,
          thread: { id: "thread:t1", count: 2, lastTs: at(5), people: [ana] },
        },
      ],
      onThread,
    );
    expect(view.getByText(en["channelSkins.thread"])).toBeInTheDocument();
    expect(
      view.getByText(en["channelSkins.replies"].replace("{count}", "2"), {
        exact: false,
      }),
    ).toBeInTheDocument();
    // No "started earlier" line: deco.chat shows the card alone.
    expect(
      view.queryByText(en["channelSkins.threadStartedEarlier"]),
    ).toBeNull();
    fireEvent.click(view.getByRole("button"));
    expect(onThread).toHaveBeenCalledTimes(1);
  });
});

/** ChatText reads the viewer's language, which needs a query client. */
const text = (element: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      {element}
    </QueryClientProvider>,
  );

describe("ChatText handles", () => {
  test("a plain @handle is a mention only where asked, and an email never is", () => {
    const on = text(
      <ChatText text="@claude-3 look at a@example.com" handles />,
    );
    const mention = on.container.querySelector(".sk-mention");
    expect(mention?.textContent).toBe("@claude-3");
    expect(on.container.querySelectorAll(".sk-mention")).toHaveLength(1);
    // A package scope is no mention.
    const scope = text(<ChatText text="npm i @types/node" handles />);
    expect(scope.container.querySelector(".sk-mention")).toBeNull();
    // A link after an @ stays a link.
    const link = text(<ChatText text="ping @https://example.com/a" handles />);
    expect(link.container.querySelector("a")).not.toBeNull();
    const off = text(<ChatText text="@claude-3 look" />);
    expect(off.container.querySelector(".sk-mention")).toBeNull();
    expect(off.container.textContent).toBe("@claude-3 look");
  });
});
