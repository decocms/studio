/**
 * Tests for the SSE watch handler — `GET /api/:org/watch`.
 *
 * The handler emits only a `connected` frame on connect followed by live
 * events. Clients use `COLLECTION_THREADS_LIST` for their initial state.
 * The handler logic itself lives in `app.ts`; we mount it directly on an
 * inline Hono app so the test doesn't have to bootstrap the full studio
 * application.
 */

import { describe, expect, test } from "bun:test";
import {
  TASK_BOARD_ITEM_DELETED_EVENT,
  TASK_BOARD_ITEM_PRS_UPDATED_EVENT,
  TASK_BOARD_ITEM_UPDATED_EVENT,
} from "@decocms/shared/task-board";
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import { type SSEEvent, sseHub } from "@/event-bus";
import { watchHandler } from "./app";
import type { Env } from "./hono-env";
import type { Thread } from "@/storage/types";

interface WatchTestSetup {
  app: Hono<Env>;
  listCalls: number;
}

function makeWatchApp(opts?: {
  threads?: Thread[];
  listError?: Error;
  orgId?: string;
  /** The projects the member's role is limited to. */
  projects?: string[];
}): WatchTestSetup {
  let listCalls = 0;
  const threads = opts?.threads ?? [];
  const orgId = opts?.orgId ?? "org_1";

  const ctx = {
    organization: { id: orgId, slug: "acme" },
    auth: {
      user: { id: "user_1" },
      permissions: opts?.projects ? { projects: opts.projects } : {},
      permissionsOrganizationId: orgId,
    },
    access: { getRole: () => "a-custom-role" },
    storage: {
      threads: {
        list: async () => {
          listCalls += 1;
          if (opts?.listError) {
            throw opts.listError;
          }
          return { threads, total: threads.length };
        },
      },
    },
  } as unknown as StudioContext;

  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("studioContext", ctx);
    await next();
  });
  app.get("/watch", watchHandler);

  return {
    app,
    get listCalls() {
      return listCalls;
    },
  };
}

/**
 * Read SSE frames from a streaming response until both the `connected` and
 * (optionally) `snapshot` events have arrived, then cancel the body so the
 * handler's keepalive interval shuts down and the test process exits.
 *
 * The watch handler holds the response open indefinitely (keepalive + onAbort
 * wait); reading the whole body would hang the test.
 */
async function readUntilFrames(
  res: Response,
  options: { requireSnapshot: boolean; timeoutMs?: number },
): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const timeoutMs = options.timeoutMs ?? 1000;
  const deadline = Date.now() + timeoutMs;
  let buf = "";

  try {
    while (Date.now() < deadline) {
      const readPromise = reader.read();
      const timeoutPromise = new Promise<{ done: true; value: undefined }>(
        (resolve) =>
          setTimeout(
            () => resolve({ done: true, value: undefined }),
            Math.max(0, deadline - Date.now()),
          ),
      );
      const { done, value } = await Promise.race([readPromise, timeoutPromise]);
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      const hasConnected = buf.includes("event: connected");
      const hasSnapshot = buf.includes("event: snapshot");
      if (
        hasConnected &&
        (options.requireSnapshot ? hasSnapshot : true) &&
        // Drain at least one full frame boundary so callers see complete data
        buf.includes("\n\n")
      ) {
        if (!options.requireSnapshot) {
          // Wait one short tick to give the handler a chance to emit a snapshot
          // we don't want — if it shows up, the negative-case assertion catches it.
          await new Promise((r) => setTimeout(r, 50));
          const racePromise = reader.read();
          const tinyTimeout = new Promise<{ done: true; value: undefined }>(
            (resolve) =>
              setTimeout(() => resolve({ done: true, value: undefined }), 30),
          );
          const tail = await Promise.race([racePromise, tinyTimeout]);
          if (!tail.done && tail.value) {
            buf += decoder.decode(tail.value, { stream: true });
          }
        }
        break;
      }
    }
  } finally {
    buf += decoder.decode();
    await reader.cancel().catch(() => {});
  }

  return buf;
}

/** What a listener receives of `events`, as the text of its stream. */
async function streamOf(
  app: Hono<Env>,
  orgId: string,
  events: SSEEvent[],
): Promise<string> {
  const res = await app.request("/watch");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const read = async () => {
    text += decoder.decode((await reader.read()).value, { stream: true });
  };
  await read();
  while (sseHub.countForOrg(orgId) === 0) await Bun.sleep(1);
  const last = boardEvent("test.last", "last", {});
  for (const event of [...events, last]) sseHub.emit(orgId, event);
  while (!text.includes(last.type)) await read();
  await reader.cancel();
  return text;
}

function boardEvent(type: string, subject: string, data: unknown): SSEEvent {
  return {
    id: crypto.randomUUID(),
    type,
    source: "task-board",
    subject,
    data,
    time: "2026-01-01T00:00:00.000Z",
  };
}

function makeThread(overrides: Partial<Thread>): Thread {
  return {
    id: overrides.id ?? "thrd_1",
    organization_id: overrides.organization_id ?? "org_1",
    title: overrides.title ?? "Test thread",
    description: overrides.description ?? null,
    status: overrides.status ?? "completed",
    trigger_id: overrides.trigger_id ?? null,
    context_start_message_id: overrides.context_start_message_id ?? null,
    run_owner_pod: overrides.run_owner_pod ?? null,
    run_config: overrides.run_config ?? null,
    run_started_at: overrides.run_started_at ?? null,
    last_progress_at: overrides.last_progress_at ?? null,
    virtual_mcp_id: overrides.virtual_mcp_id ?? "",
    branch: overrides.branch ?? null,
    harness_id: overrides.harness_id ?? null,
    metadata: overrides.metadata ?? {},
    created_at: overrides.created_at ?? "2026-01-01T00:00:00.000Z",
    updated_at: overrides.updated_at ?? "2026-01-01T00:00:00.000Z",
    created_by: overrides.created_by ?? "user_1",
    updated_by: overrides.updated_by,
    hidden: overrides.hidden ?? false,
    message_storage_version: overrides.message_storage_version ?? 1,
  };
}

describe("GET /api/:org/watch", () => {
  test("returns 200 with text/event-stream content type", async () => {
    const setup = makeWatchApp({ threads: [] });
    const res = await setup.app.request("/watch");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await res.body!.cancel().catch(() => {});
  });

  test("emits the `connected` frame on connect and does NOT emit a snapshot", async () => {
    const setup = makeWatchApp({
      threads: [makeThread({ id: "t-1" })],
    });
    const res = await setup.app.request("/watch?types=decopilot.thread.*");
    const body = await readUntilFrames(res, { requireSnapshot: false });
    expect(body).toContain("event: connected");
    expect(body).not.toContain("event: snapshot");
    expect(setup.listCalls).toBe(0);
  });

  test("sends a card of a project the role hides only as its removal", async () => {
    const attribution = (virtualMcpId: string) => ({
      virtualMcpId,
      repo: null,
      threads: [],
    });
    const eventsOf = (id: string, project: string) => [
      boardEvent(TASK_BOARD_ITEM_UPDATED_EVENT, id, {
        id,
        title: `title of ${id}`,
        ...attribution(project),
      }),
      boardEvent(TASK_BOARD_ITEM_PRS_UPDATED_EVENT, id, {
        id,
        prs: [{ title: `pull request of ${id}` }],
        card: attribution(project),
      }),
    ];
    const events = [
      ...eventsOf("card_open", "vir_open"),
      ...eventsOf("card_hidden", "vir_hidden"),
    ];

    const limited = await streamOf(
      makeWatchApp({ orgId: "org_limited", projects: ["*", "!vir_hidden"] })
        .app,
      "org_limited",
      events,
    );
    expect(limited).toContain("title of card_open");
    expect(limited).toContain("pull request of card_open");
    expect(limited).not.toContain("of card_hidden");
    expect(limited).toContain(
      `event: ${TASK_BOARD_ITEM_DELETED_EVENT}\ndata: ${JSON.stringify({
        ...events[2],
        type: TASK_BOARD_ITEM_DELETED_EVENT,
        data: { id: "card_hidden" },
      })}`,
    );

    const unlimited = await streamOf(
      makeWatchApp({ orgId: "org_unlimited" }).app,
      "org_unlimited",
      events,
    );
    for (const { data } of events) {
      expect(unlimited).toContain(JSON.stringify(data));
    }
    expect(unlimited).not.toContain(TASK_BOARD_ITEM_DELETED_EVENT);
  });
});
