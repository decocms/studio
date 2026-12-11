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
  channel_connection_id: null,
  channel_conversation_id: null,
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
