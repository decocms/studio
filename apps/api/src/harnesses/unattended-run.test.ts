import { describe, expect, test } from "bun:test";
import { TASK_RUN_INSTRUCTIONS_KEY } from "@/harnesses/claude-code-env";
import { AUTOMATION_THREAD_KEY } from "@/storage/automations";
import {
  isPreviewWatched,
  isUnattendedRun,
  isUnattendedThread,
} from "./unattended-run";

const chat = { title: "Fix the header", created_by: "user_1", metadata: {} };
const base = { runClass: undefined, thread: chat };

describe("isUnattendedRun", () => {
  test("a chat a member opened has that member in it", () => {
    expect(isUnattendedRun(base)).toBe(false);
  });

  test("a legacy chat row without metadata or trigger is still a chat", () => {
    const thread = {
      title: null,
      created_by: "user_1",
      metadata: null,
      trigger_id: null,
    };
    expect(isUnattendedRun({ ...base, thread })).toBe(false);
  });

  test("a thread a trigger created is unattended", () => {
    const thread = { ...chat, trigger_id: "trig_1" };
    expect(isUnattendedRun({ ...base, thread })).toBe(true);
  });

  test("an automation's thread is unattended, manual run included", () => {
    const thread = {
      ...chat,
      trigger_id: null,
      metadata: { [AUTOMATION_THREAD_KEY]: "auto_1" },
    };
    expect(isUnattendedRun({ ...base, thread })).toBe(true);
  });

  test("a board run's thread is unattended", () => {
    const thread = {
      ...chat,
      title: "Super Agent: Fix the header",
      metadata: { [TASK_RUN_INSTRUCTIONS_KEY]: "Work the card." },
    };
    expect(isUnattendedRun({ ...base, thread })).toBe(true);
  });

  test("a thread with a board tool surface is unattended: reviewer and Jira", () => {
    const reviewer = { ...chat, title: "Reviewer: Fix the header" };
    const jira = { ...chat, metadata: { source: "jira" } };
    expect(isUnattendedRun({ ...base, thread: reviewer })).toBe(true);
    expect(isUnattendedRun({ ...base, thread: jira })).toBe(true);
  });

  test("a classed run is unattended even on a chat a member opened", () => {
    for (const runClass of ["new_task", "reviewer", "retry", "triggered"]) {
      expect(isUnattendedRun({ ...base, runClass })).toBe(true);
    }
  });

  test("a thread stamped with any source is unattended", () => {
    const thread = { ...chat, metadata: { source: "other" } };
    expect(isUnattendedRun({ ...base, thread })).toBe(true);
  });

  test("a missing thread is unattended", () => {
    expect(isUnattendedRun({ ...base, thread: null })).toBe(true);
    expect(isUnattendedRun({ ...base, thread: undefined })).toBe(true);
  });
});

describe("isUnattendedThread", () => {
  test("reads the thread alone", () => {
    expect(isUnattendedThread(chat)).toBe(false);
    expect(isUnattendedThread({ ...chat, trigger_id: "trig_1" })).toBe(true);
  });

  test("a source other than Jira does not make a thread unattended by itself", () => {
    expect(isUnattendedThread({ ...chat, metadata: { source: "other" } })).toBe(
      false,
    );
  });
});

describe("isPreviewWatched", () => {
  const agentRepository = { url: "https://github.com/acme/web" };
  const builtin = async () => true;
  const madeBySomeone = async () => false;
  const notAsked = async (): Promise<boolean> => {
    throw new Error("only a card's run on an agent with a repository asks");
  };
  const cardRun = (metadata: Record<string, unknown> = {}) => ({
    ...chat,
    metadata: {
      [TASK_RUN_INSTRUCTIONS_KEY]: "Work the card.",
      repository: agentRepository,
      ...metadata,
    },
  });

  test("a chat is, when its agent has a repository", async () => {
    const watched = (repository: typeof agentRepository | null | undefined) =>
      isPreviewWatched({
        agentRepository: repository,
        thread: chat,
        startedByBuiltin: notAsked,
      });
    expect(await watched(agentRepository)).toBe(true);
    expect(await watched(null)).toBe(false);
    expect(await watched(undefined)).toBe(false);
  });

  test("a card's run is not when a built-in started it", async () => {
    const thread = cardRun();
    expect(
      await isPreviewWatched({
        agentRepository,
        thread,
        startedByBuiltin: builtin,
      }),
    ).toBe(false);
    expect(
      await isPreviewWatched({
        agentRepository,
        thread,
        startedByBuiltin: madeBySomeone,
      }),
    ).toBe(true);
    expect(
      await isPreviewWatched({
        agentRepository: null,
        thread,
        startedByBuiltin: notAsked,
      }),
    ).toBe(false);
  });

  test("a built-in's run on a pull request's branch is, in the agent's repository", async () => {
    const pinned = (repository: { url: string }) =>
      isPreviewWatched({
        agentRepository,
        thread: cardRun({ pinnedRef: "fix/header", repository }),
        startedByBuiltin: builtin,
      });
    expect(await pinned({ url: "https://github.com/acme/web.git" })).toBe(true);
    expect(await pinned({ url: "https://github.com/acme/other" })).toBe(false);
  });
});
