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
  const { run, takeTurn } = createCallQueue((name, { calls }) => {
    const answer = Promise.withResolvers<BoardAppAnswers>();
    sent.push([
      name,
      ...calls.map(({ tool, input }) => String(input.title ?? tool)),
    ]);
    answers.push(answer);
    return answer.promise;
  });
  return { call: run, takeTurn, sent, answers };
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

    const answer = { status: 200, body: {} };
    answers[0]?.resolve({ results: [answer] });
    expect(await first).toEqual(answer);
    await pass(10);
    expect(sent.at(-1)).toEqual([WRITE, "a2"]);
    answers.at(-1)?.reject(new Error("the host gave up"));
    await expect(second).rejects.toThrow("the host gave up");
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

  it("leave after 3 seconds when the host refused the one before", async () => {
    const { call, sent, answers } = newQueue();
    const refused = call(listTags);
    await pass(10);
    answers[0]?.reject(new Error("Too many calls"));
    await expect(refused).rejects.toThrow("Too many calls");
    void call(listTags);
    await pass(2_900);
    expect(sent).toHaveLength(1);
    await pass(100);
    expect(sent).toHaveLength(2);
  });

  it("stay under 30 a minute with the waits, which leave some to the person", async () => {
    const { call, takeTurn, sent } = newQueue();
    let waits = 0;
    const keepWaiting = async (): Promise<void> => {
      await takeTurn(4);
      waits += 1;
      return keepWaiting();
    };
    void keepWaiting();
    await pass(60_000);
    for (let click = 0; click < 4; click++) {
      void call(listTags);
      await pass(10);
    }
    expect(sent).toHaveLength(4);
    expect(waits).toBeGreaterThan(15);
    expect(waits + sent.length).toBeLessThan(30);

    // Nor do the person's calls put a wait off for long.
    const before = waits;
    await pass(5_500);
    expect(waits).toBeGreaterThan(before);
  });
});
