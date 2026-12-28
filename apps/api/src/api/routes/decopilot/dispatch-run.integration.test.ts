/**
 * Where a turn's chunk numbers start, with the real `run_acked_seq` row. Every
 * turn of a thread shares that row, so a turn that ended must not write it.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import type { UIMessageChunk } from "ai";
import type { StudioDatabase } from "@/database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "@/database/test-db-pg";
import { SqlThreadStorage } from "@/storage/threads";
import { buildAgentSandboxUiStream } from "./dispatch-run";

const ORG = "org_1";
const THREAD = "thrd_1";
const ANSWER: UIMessageChunk[] = [
  { type: "start", messageId: "msg_2" },
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: "answer" },
  { type: "text-end", id: "t1" },
  { type: "finish", finishReason: "stop" },
];

describe("a turn's chunk numbers (real Postgres)", () => {
  let database: StudioDatabase;
  let threads: SqlThreadStorage;

  beforeAll(async () => {
    database = await connectTestPgDatabase();
  });
  afterAll(() => closeTestPgDatabase(database));
  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    threads = new SqlThreadStorage(database.db);
    await threads.create({
      id: THREAD,
      organization_id: ORG,
      created_by: "user_1",
    });
  });

  /** Stream `chunks` as one turn, wired as `prepareRun` does. */
  async function runTurn(
    fenceToken: string,
    chunks: AsyncIterable<UIMessageChunk>,
  ) {
    const log: { seq: number; chunk: UIMessageChunk }[] = [];
    const startSeq = await threads.getAckedSeq(THREAD, ORG);
    const stream = buildAgentSandboxUiStream({
      runId: THREAD,
      fenceToken,
      streamBuffer: {
        publishRawChunk: async (_id, chunk, dedup) => {
          log.push({ seq: dedup?.seq ?? 0, chunk: chunk as UIMessageChunk });
          return true;
        },
        publishDone: async () => true,
      },
      chunks,
      startSeq,
      initialAckSeq: startSeq,
      readAckedSeq: () => threads.getAckedSeq(THREAD, ORG),
      onPublished: (seq) => threads.bumpAckedSeq(THREAD, ORG, fenceToken, seq),
      title: {
        currentThreadTitle: "title",
        threadId: THREAD,
        persistTitle: async () => {},
      },
      hooks: {},
    });
    await stream.getReader().read();
    return log;
  }

  const wholeAnswer = ANSWER.map((chunk, i) => ({ seq: i + 1, chunk }));

  it("a late write from the previous turn does not move the new one", async () => {
    await threads.setRunFence(THREAD, "turn-1");
    await threads.setRunFence(THREAD, "turn-2");
    const log = await runTurn(
      "turn-2",
      (async function* () {
        await threads.bumpAckedSeq(THREAD, ORG, "turn-1", 7);
        yield* ANSWER;
      })(),
    );
    expect(log).toEqual(wholeAnswer);
    expect(await threads.getAckedSeq(THREAD, ORG)).toBe(ANSWER.length);
  });

  it("a turn stopped while it waits to join does not move the next one", async () => {
    await threads.setRunFence(THREAD, "turn-1");
    await threads.bumpAckedSeq(THREAD, ORG, "turn-1", 3);
    const joining = Promise.withResolvers<void>();
    const stopped = runTurn(
      "turn-1",
      (async function* () {
        joining.resolve();
        yield { type: "text-delta", id: "t1", delta: "stopped" } as const;
        throw new Error("aborted");
      })(),
    );
    const ended = stopped.then(
      () => "finished",
      () => "aborted",
    );
    await joining.promise;

    // The user stopped it, and the queued message starts at once.
    await threads.setRunFence(THREAD, "turn-2");
    const log = await runTurn(
      "turn-2",
      (async function* () {
        expect(await ended).toBe("aborted");
        yield* ANSWER;
      })(),
    );
    expect(log).toEqual(wholeAnswer);
  });
});
