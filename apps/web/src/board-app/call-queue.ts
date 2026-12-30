/**
 * When the page's calls to Studio leave. Hosts limit how often a page may call
 * them, some to 30 times a minute: the calls of one moment travel together, and
 * after a burst of 8 one request leaves every 3 seconds, with all that gathered.
 */
import {
  BOARD_APP_MAX_CALLS,
  BOARD_APP_READ_TOOL,
  BOARD_APP_WRITE_TOOL,
  BOARD_APP_WRITES,
  type BoardAppAnswers,
  type BoardAppCall,
  changedCard,
} from "@decocms/shared/task-board-app";

type Answer = BoardAppAnswers["results"][number];

/** Asks the host to run `calls` with one of the server's two tools. */
type Send = (
  tool: typeof BOARD_APP_READ_TOOL | typeof BOARD_APP_WRITE_TOOL,
  request: { calls: BoardAppCall[] },
) => Promise<BoardAppAnswers>;

interface Queued {
  call: BoardAppCall;
  resolve: (answer: Answer) => void;
  reject: (error: unknown) => void;
}

const GATHER_MS = 10;
const BURST = 8;
const MS_PER_CALL = 3_000;

const WRITES: ReadonlySet<string> = new Set(BOARD_APP_WRITES);
/** These wait on another service, and the calls beside them would too. */
const SLOW: ReadonlySet<string> = new Set([
  "TASK_BOARD_ITEM_PRS_GET",
  "TASK_BOARD_PREVIEW_PROBE",
]);

const isWrite = ({ call }: Queued) => WRITES.has(call.tool);
const isSlow = ({ call }: Queued) => SLOW.has(call.tool);

export function createCallQueue(
  send: Send,
): (call: BoardAppCall) => Promise<Answer> {
  let queue: Queued[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let allowance = BURST;
  let allowanceAt = Date.now();
  /** The cards with a change on its way. */
  const changing = new Set<string>();

  /** A card's next change waits for the answer to the one before. */
  const isHeld = (queued: Queued) =>
    !isSlow(queued) && changing.has(changedCard(queued.call) ?? "");

  /** What leaves next: the person's changes first, the slow calls last. */
  function takeBatch(): Queued[] {
    const ready = queue.filter((queued) => !isHeld(queued));
    const rank = (queued: Queued) =>
      (isSlow(queued) ? 2 : 0) + (isWrite(queued) ? 0 : 1);
    const next = Math.min(...ready.map(rank));
    const batch = ready
      .filter((queued) => rank(queued) === next)
      .slice(0, BOARD_APP_MAX_CALLS);
    queue = queue.filter((queued) => !batch.includes(queued));
    return batch;
  }

  function schedule(): void {
    if (timer || queue.every(isHeld)) return;
    const now = Date.now();
    allowance = Math.min(BURST, allowance + (now - allowanceAt) / MS_PER_CALL);
    allowanceAt = now;
    const wait = Math.max(GATHER_MS, (1 - allowance) * MS_PER_CALL);
    timer = setTimeout(run, wait);
  }

  async function run(): Promise<void> {
    timer = undefined;
    const batch = takeBatch();
    const [first] = batch;
    if (!first) return;
    allowance -= 1;
    const cards = isSlow(first)
      ? []
      : batch.flatMap(({ call }) => changedCard(call) ?? []);
    for (const card of cards) changing.add(card);
    schedule();
    try {
      const { results } = await send(
        isWrite(first) ? BOARD_APP_WRITE_TOOL : BOARD_APP_READ_TOOL,
        { calls: batch.map(({ call }) => call) },
      );
      batch.forEach(({ resolve, reject }, i) => {
        const answer = results[i];
        if (answer) resolve(answer);
        else reject(new Error("No answer"));
      });
    } catch (error) {
      for (const { reject } of batch) reject(error);
    }
    for (const card of cards) changing.delete(card);
    schedule();
  }

  return (call) =>
    new Promise((resolve, reject) => {
      queue.push({ call, resolve, reject });
      schedule();
    });
}
