import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  spyOn,
} from "bun:test";
import type { StudioContext } from "@/core/studio-context";
import { sseHub } from "@/event-bus";
import { boardCursor, waitForBoardChanges } from "./changes";

const ORG = "org_example";
/** Someone who sees every card, so the wait reads nothing from the storage. */
const owner = {
  auth: {},
  organization: { id: ORG, role: "owner" },
  access: { getRole: () => "owner" },
} as unknown as StudioContext;

/** Lets everything go on that doesn't wait for the clock. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 100; turn++) await Promise.resolve();
}

describe("a wait for changes that its caller cancels", () => {
  // The clock stands still, so no wait ends by itself.
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("ends at once and leaves no listener behind", async () => {
    const cursor = boardCursor(ORG);
    const hubListeners = sseHub.count;
    const caller = new AbortController();
    const letGo = spyOn(caller.signal, "removeEventListener");
    const ended = jest.fn();
    void waitForBoardChanges(owner, cursor, caller.signal).then(ended);
    await settle();
    expect(ended).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);

    caller.abort();
    await settle();
    expect(ended).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(sseHub.count).toBe(hubListeners);

    // An event wakes every wait of its organization, and a wait that wakes
    // lets go of its caller's signal.
    letGo.mockClear();
    sseHub.emit(ORG, {
      id: "event_1",
      type: "task-board.item.updated",
      source: "test",
      time: "",
    });
    expect(boardCursor(ORG).seen).toEqual(["event_1"]);
    expect(letGo).not.toHaveBeenCalled();
  });
});
