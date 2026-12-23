import { describe, expect, test } from "bun:test";

describe("DBOS worker queue selection", () => {
  test("worker role listens to all run queues, including the hosted-harness child workflow", async () => {
    const source = await Bun.file(
      new URL("./index.ts", import.meta.url),
    ).text();

    // Match the RUN_QUEUES array literal and assert membership, rather than an
    // exact one-line form — survives reformatting and added queues.
    const runQueues = source.match(/const RUN_QUEUES = \[([\s\S]*?)\]/)?.[1];
    expect(runQueues).toBeDefined();
    for (const queue of [
      "AUTOMATIONS_QUEUE",
      "THREAD_GATE_QUEUE",
      "HOSTED_HARNESS_QUEUE",
      "BACKGROUND_TOOLS_QUEUE",
      // The review sweeper AWAITS its enqueued read, so an "api"-role pod that
      // enqueued one no worker dequeues would block until the workflow timeout
      // — every sweep, forever.
      "GITHUB_READS_QUEUE",
      "JIRA_BACKFILL_QUEUE",
    ]) {
      expect(runQueues).toContain(queue);
    }
    expect(runQueues).not.toContain("PROJECTOR_QUEUE");
  });

  test("worker pods run channel events, and a shutdown hands off those it left", async () => {
    const source = await Bun.file(
      new URL("./index.ts", import.meta.url),
    ).text();
    const runQueues = source.match(/const RUN_QUEUES = \[([\s\S]*?)\]/)?.[1];
    expect(runQueues).toContain("CHANNEL_EVENTS_QUEUE");
    const handedOff = source.match(
      /const HANDED_OFF_QUEUES = \[([\s\S]*?)\]/,
    )?.[1];
    expect(handedOff).toContain("THREAD_GATE_QUEUE");
    expect(handedOff).toContain("CHANNEL_EVENTS_QUEUE");
    expect(handedOff).toContain("CHANNEL_SEGMENTS_QUEUE");
    expect(handedOff).toContain("JIRA_BACKFILL_QUEUE");
  });
});
