import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { describe, expect, test } from "bun:test";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { en } from "@/i18n/en/index.ts";
import { ChatView, type ChatMessage, skinOf } from "./index.tsx";

const draw = (messages: ChatMessage[]) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatView skin="jira" messages={messages} />
    </QueryClientProvider>,
  );

const card: ChatMessage = {
  id: "issue:10001",
  ts: "2026-11-23T10:00:00.000Z",
  author: { id: "acct-alice", name: "Alice" },
  text: "Steps to reproduce",
  issue: {
    key: "EX-1",
    url: "https://example.atlassian.net/browse/EX-1",
    summary: "Checkout button does nothing",
    status: "In Progress",
    stage: "doing",
    assignee: { id: "acct-bob", name: "Bob" },
    type: "Bug",
    priority: "High",
  },
};

describe("skinOf", () => {
  test("Jira wears its own skin", () => {
    expect(skinOf("jira")).toBe("jira");
  });
});

describe("Jira skin", () => {
  test("the issue reads as a card: key linking to Jira, summary, status, assignee, type and priority", () => {
    const view = draw([card]);
    const key = view.getByRole("link", { name: "EX-1" });
    expect(key).toHaveAttribute(
      "href",
      "https://example.atlassian.net/browse/EX-1",
    );
    expect(view.getByRole("heading").textContent).toBe(
      "Checkout button does nothing",
    );
    const status = view.getByText("In Progress");
    expect(status).toHaveAttribute("data-stage", "doing");
    expect(view.getByText("Bob")).toBeInTheDocument();
    expect(view.getByText("Bug · High")).toBeInTheDocument();
    expect(view.getByText("Steps to reproduce")).toBeInTheDocument();
  });

  test("an issue without a link or a status still shows its key", () => {
    const view = draw([
      {
        ...card,
        issue: { key: "EX-2", summary: "No status yet", stage: null },
      },
    ]);
    expect(view.queryByRole("link")).toBeNull();
    expect(view.getByText("EX-2")).toBeInTheDocument();
  });

  test("a change is one muted line: author, what changed, when", () => {
    const view = draw([
      {
        id: "change:1",
        ts: "2026-11-24T10:00:00.000Z",
        author: { id: "acct-alice", name: "Alice" },
        text: "status: To Do → In Progress",
        change: true,
      },
    ]);
    const line = view.container.querySelector('[data-message-id="change:1"]');
    expect(line).toHaveClass("sk-muted");
    expect(line?.textContent).toContain("Alice");
    expect(line?.textContent).toContain("status: To Do → In Progress");
    expect(line?.querySelector("article, h4")).toBeNull();
  });

  test("a comment shows its author and says when it was edited; a withheld one says so", () => {
    const view = draw([
      {
        id: "comment:1",
        ts: "2026-11-25T10:00:00.000Z",
        author: { id: "acct-bob", name: "Bob" },
        text: "On it",
        edited: true,
      },
      {
        id: "comment:2",
        ts: "2026-11-25T11:00:00.000Z",
        author: { id: "acct-alice", name: "Alice" },
        withheld: true,
      },
    ]);
    expect(view.getByText("On it")).toBeInTheDocument();
    expect(view.getByText(en["channelSkins.edited"])).toBeInTheDocument();
    expect(view.getByText(en["channelSkins.withheld"])).toBeInTheDocument();
  });
});
