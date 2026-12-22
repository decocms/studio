import { setupComponentTest } from "../../../test/setup";
setupComponentTest();
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { MonitorBoard } from "./board";
import type { Alert } from "@/hooks/use-alerts";
import * as realSsePool from "@/hooks/watch-sse-pool";
import { en } from "@/i18n/en/index.ts";
import * as realAskInChat from "@/hooks/use-ask-in-chat";
import * as realMembers from "@/hooks/use-members";
import * as realStudioTools from "@/lib/studio-tools";
import { KEYS } from "@/lib/query-keys";

const { StudioToolError } = realStudioTools;
const ORG = "acme";

const state = {
  /** What reading the open alerts does: an error to throw, or the rows. */
  open: [] as Alert[] | Error,
};

const restore = {
  ssePool: { ...realSsePool },
  studioTools: { ...realStudioTools },
  askInChat: { ...realAskInChat },
  members: { ...realMembers },
};
afterAll(() => {
  mock.module("@/hooks/watch-sse-pool", () => restore.ssePool);
  mock.module("@/lib/studio-tools", () => restore.studioTools);
  mock.module("@/hooks/use-ask-in-chat", () => restore.askInChat);
  mock.module("@/hooks/use-members", () => restore.members);
});
mock.module("@/hooks/watch-sse-pool", () => ({
  ...restore.ssePool,
  alertsWatchView: { subscribe: () => () => {} },
}));
const studio = {
  call: async (name: string, input: { status?: string }) => {
    if (name === "ALERT_RULES_LIST") return { rules: [] };
    if (input.status === "acked") return { alerts: [], nextCursor: null };
    if (state.open instanceof Error) throw state.open;
    return { alerts: state.open };
  },
};
mock.module("@/lib/studio-tools", () => ({
  ...restore.studioTools,
  useStudioTools: () => studio,
}));

mock.module("@/hooks/use-ask-in-chat", () => ({
  ...restore.askInChat,
  useAskInChat: () => () => {},
}));
mock.module("@/hooks/use-members", () => ({
  ...restore.members,
  useMembersQuery: () => ({ data: undefined }),
}));

const { AlertsView, targetOf } = await import("./alerts-view");

const alert: Alert = {
  id: "alert-1",
  source: "order-monitor",
  subjectId: "store-1",
  rule: "orders_drop",
  title: "Orders dropped",
  body: "",
  link: null,
  createdAt: "2026-11-01T12:00:00Z",
  ackedAt: null,
  ackedBy: null,
  ackedByName: null,
  ackNote: null,
  taskBoardItemId: null,
  taskKeySeq: null,
};

const board: MonitorBoard = {
  checkedAt: null,
  dayStart: "2026-11-01T03:00:00Z",
  kpis: [],
  channels: null,
  devices: null,
  stores: [],
  unreadStores: [],
  deploys: null,
  deployHistory: null,
  signals: [],
  projects: [],
  experiments: null,
  sources: [],
};

const FULL = en["monitor.alerts.unread.title"];
const OUTDATED = en["monitor.alerts.outdated.title"];
const ACK = en["monitor.signal.ack"];

function renderView() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRootRoute({
    component: () => (
      <AlertsView
        orgSlug={ORG}
        board={board}
        nothingMonitored={false}
        scoped={false}
        onConnect={() => {}}
        onOpen={() => {}}
      />
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  /** What the SSE event and the poll do. */
  const refresh = () =>
    act(() => client.invalidateQueries({ queryKey: KEYS.alertsAll(ORG) }));
  return { view, refresh };
}

describe("AlertsView when the open alerts can't be read", () => {
  beforeEach(() => {
    state.open = [alert];
  });

  test("a failed refresh keeps the rows and their action, with a notice", async () => {
    const { view, refresh } = renderView();
    await view.findByText(ACK);
    expect(view.queryByText(OUTDATED)).toBeNull();

    state.open = new StudioToolError("Internal error", 500);
    await refresh();
    await view.findByText(OUTDATED);
    expect(view.getByText(ACK)).toBeTruthy();
    expect(view.queryByText(FULL)).toBeNull();

    state.open = [alert];
    await act(async () => view.getByText(en["monitor.read.retry"]).click());
    await view.findByText(ACK);
    expect(view.queryByText(OUTDATED)).toBeNull();
  });

  test("a first read that fails takes the whole screen", async () => {
    state.open = new StudioToolError("Internal error", 500);
    const { view } = renderView();
    await view.findByText(FULL);
    expect(view.queryByText(OUTDATED)).toBeNull();
  });

  test("losing access drops the rows already read", async () => {
    const { view, refresh } = renderView();
    await view.findByText(ACK);
    state.open = new StudioToolError("Not in your plan", 403);
    await refresh();
    await view.findByText(en["monitor.read.plan.title"]);
    expect(view.queryByText(ACK)).toBeNull();
  });
});

describe("targetOf a memory alert", () => {
  test("opens the site's day from the alert's link", () => {
    expect(
      targetOf(
        {
          ...alert,
          source: "worker_memory",
          subjectId: "site-1",
          rule: "memory_overflow_critical",
          link: "/acme/monitoring?date=2026-12-10",
        },
        new Map(),
      ),
    ).toEqual({ date: "2026-12-10" });
  });
});
