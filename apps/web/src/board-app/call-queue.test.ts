import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import type {
  BoardAppAnswers,
  BoardAppCall,
} from "@decocms/shared/task-board-app";
import { createCallQueue } from "./call-queue";

const READ = "TASK_BOARD_APP_READ";
const WRITE = "TASK_BOARD_APP_WRITE";

const save = (id: string, title: string): BoardAppCall => ({
  tool: "TASK_BOARD_ITEM_UPDATE",
  input: { id, title },
});
const listTags: BoardAppCall = { tool: "TAGS_LIST", input: {} };

/** A queue whose host answers when the test says. */
function newQueue() {
  const sent: string[][] = [];
  const answers: PromiseWithResolvers<BoardAppAnswers>[] = [];
  const call = createCallQueue((name, { calls }) => {
    const answer = Promise.withResolvers<BoardAppAnswers>();
    sent.push([
      name,
      ...calls.map(({ tool, input }) => String(input.title ?? tool)),
    ]);
    answers.push(answer);
    return answer.promise;
  });
  return { call, sent, answers };
}

/** Lets `ms` go by, with what the promises of that time do. */
async function pass(ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += 10) {
    jest.advanceTimersByTime(10);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}

describe("the page's calls", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("travel together, the changes first and apart from the reads", async () => {
    const { call, sent } = newQueue();
    void call(listTags);
    void call(save("a", "a1"));
    void call({ tool: "TASK_BOARD_ITEM_LIST", input: {} });
    void call(save("b", "b1"));
    await pass(100);
    expect(sent).toEqual([
      [WRITE, "a1", "b1"],
      [READ, "TAGS_LIST", "TASK_BOARD_ITEM_LIST"],
    ]);
  });

  it("change a card again once the change before is answered", async () => {
    const { call, sent, answers } = newQueue();
    const first = call(save("a", "a1"));
    await pass(10);
    const second = call(save("a", "a2"));
    void call(save("b", "b1"));
    // It waits for GitHub, and no change waits for it.
    void call({
      tool: "TASK_BOARD_ITEM_PRS_GET",
      input: { taskBoardItemId: "a" },
    });
    await pass(100);
    expect(sent).toEqual([
      [WRITE, "a1"],
      [WRITE, "b1"],
      [WRITE, "TASK_BOARD_ITEM_PRS_GET"],
    ]);

    answers[0]?.reject(new Error("the host gave up"));
    await expect(first).rejects.toThrow("the host gave up");
    await pass(10);
    expect(sent.at(-1)).toEqual([WRITE, "a2"]);
    const answer = { status: 200, body: {} };
    answers.at(-1)?.resolve({ results: [answer] });
    expect(await second).toEqual(answer);
  });

  it("leave every 3 seconds after a burst of 8", async () => {
    const { call, sent } = newQueue();
    for (let i = 0; i < 9; i++) {
      void call(listTags);
      await pass(10);
    }
    expect(sent).toHaveLength(8);
    await pass(3_000);
    expect(sent).toHaveLength(9);
  });
});
