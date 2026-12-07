import { describe, expect, it } from "bun:test";
import type { AutomationsStorage } from "@/storage/automations";
import type { Automation, AutomationTrigger } from "@/storage/types";
import {
  AutomationEventDispatcher,
  MAX_TRIGGER_PAYLOAD_CHARS,
} from "./automation-event-dispatcher";
import type { ContextMessage } from "./dbos-workflow";

const automation = { id: "auto-1", name: "Test" } as unknown as Automation;

const trigger: AutomationTrigger & { automation: Automation } = {
  id: "trig-1",
  automation_id: "auto-1",
  type: "event",
  cron_expression: null,
  connection_id: "conn-1",
  event_type: "message",
  params: null,
  last_run_at: null,
  next_run_at: null,
  api_key_id: null,
  column_key: null,
  from_kind: null,
  from_statuses: [],
  created_at: new Date().toISOString(),
  automation,
};

function dispatcherFor(fire: (input: unknown) => Promise<void>) {
  const storage = {
    findActiveEventTriggers: async () => [trigger],
  } as unknown as AutomationsStorage;
  return new AutomationEventDispatcher(storage, fire as never);
}

async function fireOnce(data: unknown): Promise<ContextMessage> {
  const captured = new Promise<ContextMessage>((resolve) => {
    const dispatcher = dispatcherFor(async (input) => {
      const [message] = (input as { contextMessages: ContextMessage[] })
        .contextMessages;
      resolve(message!);
    });
    dispatcher.dispatchForEvents([
      { source: "conn-1", type: "message", data, organizationId: "org-1" },
    ]);
  });
  return captured;
}

describe("AutomationEventDispatcher.buildContextMessages", () => {
  it("passes small event data through untouched in both parts", async () => {
    const data = { hello: "world" };
    const message = await fireOnce(data);
    const dataPart = message.parts.find((p) => p.type === "data-trigger-event");
    expect(dataPart?.type).toBe("data-trigger-event");
    if (dataPart?.type === "data-trigger-event") {
      expect(dataPart.data.data).toEqual(data);
    }
  });

  it("bounds the persisted data-trigger-event part, not just the model-visible text", async () => {
    const huge = { blob: "x".repeat(2 * 1024 * 1024) };
    const message = await fireOnce(huge);
    const dataPart = message.parts.find((p) => p.type === "data-trigger-event");
    expect(dataPart?.type).toBe("data-trigger-event");
    if (dataPart?.type === "data-trigger-event") {
      expect(JSON.stringify(dataPart.data.data).length).toBeLessThan(1024);
    }
    const textPart = message.parts.find((p) => p.type === "text");
    expect(textPart?.type).toBe("text");
    if (textPart?.type === "text") {
      expect(textPart.text).toContain("[TRUNCATED]");
      expect(textPart.text.length).toBeLessThan(
        MAX_TRIGGER_PAYLOAD_CHARS + 1024,
      );
    }
  });
});

describe("AutomationEventDispatcher.dispatchGithubPullRequest", () => {
  const prTrigger = {
    ...trigger,
    id: "trig-pr",
    type: "github_pull_request" as const,
    connection_id: null,
    event_type: "github.pull_request.merged",
    params: '{"repo":"acme/storefront"}',
  };

  it("looks up each event of the delivery and fires its triggers once per delivery", async () => {
    const lookups: unknown[][] = [];
    const fired: { triggerId: string; key?: string; type?: string }[] = [];
    const storage = {
      findActiveGithubPullRequestTriggers: async (...args: unknown[]) => {
        lookups.push(args);
        return args[3] === "github.pull_request.merged" ? [prTrigger] : [];
      },
    } as unknown as AutomationsStorage;
    const dispatcher = new AutomationEventDispatcher(storage, (async (input: {
      trigger: AutomationTrigger;
      idempotencyKey?: string;
      contextMessages: ContextMessage[];
    }) => {
      const part = input.contextMessages[0]?.parts[0];
      fired.push({
        triggerId: input.trigger.id,
        key: input.idempotencyKey,
        type: part?.type === "data-trigger-event" ? part.data.type : undefined,
      });
    }) as never);

    const count = await dispatcher.dispatchGithubPullRequest(
      {
        repo: "acme/storefront",
        host: "github.com",
        repoId: "4242",
        events: [
          { type: "github.pull_request.closed", data: {} },
          { type: "github.pull_request.merged", data: {} },
        ],
      },
      "delivery-1",
    );

    expect(lookups).toEqual([
      ["github.com", "acme/storefront", "4242", "github.pull_request.closed"],
      ["github.com", "acme/storefront", "4242", "github.pull_request.merged"],
    ]);
    expect(count).toBe(1);
    expect(fired).toEqual([
      {
        triggerId: "trig-pr",
        key: "evt:github:delivery-1:trig:trig-pr",
        type: "github.pull_request.merged",
      },
    ]);
  });

  it("fires without an idempotency key when GitHub sent no delivery id", async () => {
    const keys: (string | undefined)[] = [];
    const storage = {
      findActiveGithubPullRequestTriggers: async () => [prTrigger],
    } as unknown as AutomationsStorage;
    const dispatcher = new AutomationEventDispatcher(storage, (async (input: {
      idempotencyKey?: string;
    }) => {
      keys.push(input.idempotencyKey);
    }) as never);
    await dispatcher.dispatchGithubPullRequest(
      {
        repo: "acme/storefront",
        host: "github.com",
        repoId: "4242",
        events: [{ type: "github.pull_request.merged", data: {} }],
      },
      undefined,
    );
    expect(keys).toEqual([undefined]);
  });
});

describe("AutomationEventDispatcher.dispatchAlertOpened", () => {
  const alertTrigger = (id: string, params: string | null) => ({
    ...trigger,
    id,
    type: "alert_opened" as const,
    connection_id: null,
    event_type: null,
    params,
  });
  const alert = {
    organizationId: "org-1",
    id: "alert-1",
    source: "order_monitor",
    subjectId: "conn-store",
    rule: "cancel_spike",
    title: "Cancellations at Store: 40 in an hour vs 10 expected, since 14:00",
    body: "",
    link: null,
    createdAt: "2026-12-07T17:00:00.000Z",
  };

  it("fires the org's triggers whose params match, keyed by the alert", async () => {
    const lookups: unknown[] = [];
    const fired: { triggerId: string; key?: string; data?: unknown }[] = [];
    const storage = {
      findActiveAlertOpenedTriggers: async (orgId: string) => {
        lookups.push(orgId);
        return [
          alertTrigger("trig-any", null),
          alertTrigger("trig-cancel", '{"rule":"cancel_spike"}'),
          alertTrigger("trig-orders", '{"rule":"orders_drop"}'),
        ];
      },
    } as unknown as AutomationsStorage;
    const dispatcher = new AutomationEventDispatcher(storage, (async (input: {
      trigger: AutomationTrigger;
      idempotencyKey?: string;
      contextMessages: ContextMessage[];
    }) => {
      const part = input.contextMessages[0]?.parts[0];
      fired.push({
        triggerId: input.trigger.id,
        key: input.idempotencyKey,
        data: part?.type === "data-trigger-event" ? part.data : undefined,
      });
    }) as never);

    expect(await dispatcher.dispatchAlertOpened(alert)).toBe(2);
    expect(lookups).toEqual(["org-1"]);
    const { organizationId: _, ...data } = alert;
    expect(fired).toEqual(
      ["trig-any", "trig-cancel"].map((id) => ({
        triggerId: id,
        key: `evt:alert:alert-1:trig:${id}`,
        data: { source: "alerts", type: "alert.opened", data },
      })),
    );
  });

  it("rejects when an enqueue failed, after the others settled, so the step retries", async () => {
    const fired: string[] = [];
    const storage = {
      findActiveAlertOpenedTriggers: async () => [
        alertTrigger("trig-ok", null),
        alertTrigger("trig-down", null),
      ],
    } as unknown as AutomationsStorage;
    const dispatcher = new AutomationEventDispatcher(storage, (async (input: {
      trigger: AutomationTrigger;
    }) => {
      if (input.trigger.id === "trig-down") throw new Error("queue down");
      fired.push(input.trigger.id);
    }) as never);
    await expect(dispatcher.dispatchAlertOpened(alert)).rejects.toThrow(
      "1 of 2 alert_opened runs not enqueued",
    );
    expect(fired).toEqual(["trig-ok"]);
  });

  it("fires nothing when no trigger matches", async () => {
    let fires = 0;
    const storage = {
      findActiveAlertOpenedTriggers: async () => [
        alertTrigger("trig-orders", '{"rule":"orders_drop"}'),
      ],
    } as unknown as AutomationsStorage;
    const dispatcher = new AutomationEventDispatcher(storage, (async () => {
      fires++;
    }) as never);
    expect(await dispatcher.dispatchAlertOpened(alert)).toBe(0);
    expect(fires).toBe(0);
  });

  it("rejects when an enqueue failed, once the others settled", async () => {
    const fired: string[] = [];
    const storage = {
      findActiveAlertOpenedTriggers: async () => [
        alertTrigger("trig-a", null),
        alertTrigger("trig-b", null),
      ],
    } as unknown as AutomationsStorage;
    const dispatcher = new AutomationEventDispatcher(storage, (async (input: {
      trigger: AutomationTrigger;
    }) => {
      if (input.trigger.id === "trig-a") throw new Error("system db down");
      fired.push(input.trigger.id);
    }) as never);
    await expect(dispatcher.dispatchAlertOpened(alert)).rejects.toThrow(
      "alert alert-1: 1 of 2 alert_opened runs not enqueued",
    );
    expect(fired).toEqual(["trig-b"]);
  });
});
