/**
 * One contract for every channel source: a worker's (an MCP server that
 * holds the sessions, `worker.ts`) and a native one Studio runs itself
 * (`native/`). Each provider declares its actions (`action-binding.ts`
 * binds a caller's arguments to them), says whether it can act now, and runs
 * an action already bound. Messages come in outside it: a worker pushes
 * them with its connection's token, a native source through its own route
 * or through the native webhook route (`verifyWebhook`, `handleWebhook`).
 * A native source that keeps its messages at the source is read there
 * (`readMessages`).
 */
import type { StudioContext } from "@/core/studio-context";
import { CHANNEL_WORKER_SOURCES } from "@/settings";
import type { ChannelAccountRef } from "@/storage/channel-accounts";
import type { NativeCredential } from "@/storage/channel-credentials";
import {
  type ChannelEvent,
  type ChannelMessage,
  type InsertedMessage,
  NATIVE_SOURCES,
} from "@/storage/channels";
import type { ActionInventory } from "./action-binding";
import { type ChannelTriggerEvent, MESSAGE_EVENTS } from "./trigger-events";
import { nativeProviderOf } from "./native";
import type {
  NativeWebhookContext,
  NativeWebhookScope,
  WebhookDelivery,
  WebhookVerdict,
} from "./native/webhook";
import type {
  ChannelPolicy,
  PolicyIdentitySource,
  PolicyVerdict,
} from "./policy";
import { ChannelRefusal } from "./refusal";
import { whatsappDexGuide } from "./whatsapp-dex";
import {
  callWorkerTool,
  listWorkerTools,
  notifyConnected,
  type WorkerActor,
  type WorkerTool,
  workerOf,
} from "./worker";
import { WORKER_ACTIONS } from "./worker-actions";

/** Every source Studio has a provider for: the workers', then the native ones. */
export const CHANNEL_SOURCES: readonly string[] = [
  ...CHANNEL_WORKER_SOURCES,
  ...NATIVE_SOURCES,
];

/** The connection an action runs through, in the org that holds it. */
export interface ChannelTarget {
  organizationId: string;
  connectionId: string;
}

/**
 * How the built-in Dex (`automations/builtin.ts`) speaks in a conversation,
 * in place of its prompt, which is every channel's.
 */
export interface DexGuide {
  /**
   * Files of deco's Library its team edits to say how Dex behaves here.
   * Studio puts their text in the conversation when they change
   * (`automations/turn-instructions.ts`), and after it the organization's
   * own (`ownInstructions`).
   */
  files: readonly string[];
  /** Whom a private chat is with: the channel account that a member of the
   *  organization links to their Studio user. */
  person?: ChannelAccountRef;
  /** What every turn is told, as its system message. */
  told(conversation: {
    connectionId: string;
    conversationId: string;
    /** The Studio organization Dex answers in. */
    orgSlug: string;
    /** Where its admins change what Dex may do. */
    membersUrl: string;
    /** The file of the organization's Library with its own instructions. */
    ownInstructions: string;
    /** Whether `person` is linked to a member of the organization. */
    member: boolean;
  }): string;
}

export interface ChannelProvider {
  source: string;
  runtime: "worker" | "native";
  /**
   * How the connection authenticates: a worker posts events with the
   * connection's own token (`connection-token`, which can be rotated); a
   * native source is read with a credential the org saved
   * (`org-integration`), and has no token: in its own table (Jira's
   * integration) or as the connection's credential
   * (`ctx.storage.channelCredentials`).
   */
  credential: "connection-token" | "org-integration";
  /** Every tool the source has, with what Studio does with it. */
  actions: ActionInventory;
  /** What a `channel_trigger` on its connections may start on. */
  events: readonly ChannelTriggerEvent[];
  /** How the built-in Dex speaks in a conversation here, with an account of
   *  the hub's `kind` (null: another organization's, or not known). Null, or
   *  no hook: its own prompt says enough. */
  dexGuide?(conversationId: string, kind: string | null): DexGuide | null;
  /** Throws, before any argument is checked, when it can't act now. */
  ready(ctx: StudioContext, target: ChannelTarget): Promise<void>;
  /** The tools it has now; `actions` picks the ones that run. */
  listTools(): Promise<WorkerTool[]>;
  /**
   * Runs a bound action: `tool` and `args` come from `bindAction`, never
   * straight from a caller. The channel's own refusal is a `ChannelRefusal`.
   */
  callTool(call: ProviderCall): Promise<unknown>;
  /**
   * An org's MCP connection was just authorized (its OAuth token saved);
   * `app` names the flow that did it, when the connection can't tell, and
   * `name` what was connected, when it isn't a connection (a repository).
   */
  onConnected?(
    organizationId: string,
    connectionId: string,
    app?: string,
    name?: string,
  ): Promise<void>;
  /**
   * A native source that receives webhooks
   * (`POST /api/_channels/native/:source/:connectionId/webhook`) has both
   * hooks; with only one it receives none. `verifyWebhook` checks the
   * delivery against the connection's credential (null when it has none),
   * over the exact bytes, before anything is parsed, and names the
   * delivery's id, which names its run. The id must come from signed
   * content, never from an unsigned header; a source that signs a send time
   * returns it as `timestamp`, and the route refuses a delivery more than 5
   * minutes from now (`WebhookVerdict`). `handleWebhook` maps the verified
   * payload to the events to ingest, in the `channelEvent` workflow's
   * `parse` step, on a worker, with no request and no caller
   * (`NativeWebhookScope`). A step retry, a redelivery after a failed run,
   * or a crash before the step's output is recorded runs it again for the
   * same delivery, so anything it posts to the source must be idempotent
   * there under an id derived from the delivery (deco.chat's `client_id`).
   */
  verifyWebhook?(
    delivery: WebhookDelivery,
    credential: NativeCredential | null,
  ): Promise<WebhookVerdict>;
  handleWebhook?(
    payload: unknown,
    webhook: NativeWebhookContext,
  ): Promise<ChannelEvent[]>;
  /**
   * Whether a verified delivery is one the provider maps or reacts to, read
   * off the payload alone; one it doesn't is answered without a run. Jira
   * sends every event its webhook subscribes to (sprints, worklogs, field
   * edits on issues no board shows).
   */
  acceptsWebhook?(payload: unknown): boolean;
  /**
   * The item at the source a delivery is about, when its `parse` reads that
   * item whole (a Jira issue): its runs then go one at a time per item, so
   * a read never stores over a later one. Null for a delivery about none.
   */
  webhookSerial?(payload: unknown): string | null;
  /**
   * The credential `verifyWebhook` checks a delivery against, for a source
   * that doesn't keep it as the connection's own
   * (`channels.connection_credentials`): Jira's signing secret is its
   * integration's. Null when there is none, and the delivery is refused.
   */
  webhookCredential?(
    ctx: StudioContext,
    target: ChannelTarget,
  ): Promise<NativeCredential | null>;
  /**
   * What a webhook's `channelEvent` run does once the events
   * `handleWebhook` mapped are stored, in its own `afterStore` step after
   * `tidy`: Jira copies the files of attachment messages and people's
   * pictures. Not tried again: a failure is logged, and a recovered run may
   * run it twice, so it must be idempotent. Never throws.
   */
  afterWebhookStored?(
    target: ChannelTarget,
    events: ChannelEvent[],
  ): Promise<void>;
  /**
   * A conversation's messages read at the source, newest first, for a
   * source Studio doesn't copy (CHANNELS_MESSAGE_LIST). The caller has
   * checked the conversation is the connection's and one it may read. Null
   * when it can't read there now, or a notice that says why: Studio shows
   * what it stored.
   */
  readMessages?(read: LiveRead): Promise<LiveMessages | LiveUnavailable | null>;
  /**
   * Who people are, for the connection's policy (`policy-gate.ts`), asked
   * at the source. Without it Studio answers from what it stored
   * (`storedIdentity`). Runs in the `channelEvent` workflow's `policy`
   * step, with no request and no caller; each lookup must be bounded.
   */
  policyIdentity?(policy: PolicyContext): PolicyIdentitySource;
  /**
   * The policy a connection kept before policies were the connection's
   * (`channels.connection_policies`), read while none is stored: deco.chat's
   * reply settings in its credential. Null when it kept none.
   */
  legacyPolicy?(credential: NativeCredential | null): ChannelPolicy | null;
  /**
   * After a policy is stored on the connection: deco.chat keeps what its
   * credential's old settings can say of it, for the previous release.
   */
  policySaved?(
    ctx: NativeWebhookScope,
    target: ChannelTarget,
    policy: ChannelPolicy,
  ): Promise<void>;
  /**
   * What the provider does with a batch's verdicts, in the same step,
   * after they are recorded: deco.chat says its welcome on a room's first
   * answered line and, in `room` scope, why it doesn't answer. A retry of
   * the step runs it again, so whatever it posts must be idempotent at the
   * source. Never throws.
   */
  policyApplied?(
    policy: PolicyContext & { policy: ChannelPolicy },
    outcomes: PolicyOutcome[],
  ): Promise<void>;
}

/** What a provider's policy hooks run with, for one connection. */
export interface PolicyContext {
  ctx: NativeWebhookScope;
  target: ChannelTarget;
  credential: NativeCredential | null;
}

/** One message's verdict, as `policyApplied` gets it. */
export interface PolicyOutcome {
  message: InsertedMessage;
  verdict: PolicyVerdict;
  /** Its conversation held no other message: the first contact there. */
  first: boolean;
}

/** One page of a conversation to read at its source. */
export interface LiveRead {
  ctx: StudioContext;
  target: ChannelTarget;
  conversationId: string;
  limit: number;
  /** The `nextBefore` of the page before, as this provider wrote it. */
  before?: string;
  /** Only that thread (a message's `thread_id`). */
  threadId?: string;
}

export interface LiveMessages {
  messages: ChannelMessage[];
  nextBefore: string | null;
}

/** The source refused the read for a reason the person can act on. */
export interface LiveUnavailable {
  notice: string;
}

export interface ProviderCall {
  ctx: StudioContext;
  target: ChannelTarget;
  tool: string;
  args: Record<string, unknown>;
  actor: WorkerActor;
  signal: AbortSignal;
}

/** A worker's source, over its MCP (`worker.ts`). */
export function workerProvider(source: string): ChannelProvider {
  return {
    source,
    runtime: "worker",
    credential: "connection-token",
    actions: Object.hasOwn(WORKER_ACTIONS, source)
      ? WORKER_ACTIONS[source as keyof typeof WORKER_ACTIONS]
      : {},
    events: MESSAGE_EVENTS,
    ready: async () => {
      workerOf(source);
    },
    listTools: () => listWorkerTools(source),
    callTool: ({ tool, args, actor, signal }) =>
      callWorkerTool(source, tool, args, actor, undefined, signal),
    ...(source === "whatsapp"
      ? { onConnected: notifyConnected, dexGuide: whatsappDexGuide }
      : {}),
  };
}

/** `source`'s provider: Studio's own for a native source, else its worker's. */
export function providerOf(source: string): ChannelProvider {
  return nativeProviderOf(source) ?? workerProvider(source);
}

/** What was just authorized, as `announceConnected` is told it. */
export interface Connected {
  organizationId: string;
  connectionId: string;
  app?: string;
  name?: string;
}

/** Resumes Studio's own conversations that wait for a connection. Returns
 *  whether there was any, those already resumed included. */
type ConnectWaitsResumer = (connected: Connected) => Promise<boolean>;

let resumeWaits: ConnectWaitsResumer | null = null;

/** Set at boot (app.ts). Unset, only the sources hear. */
export function setConnectWaitsResumer(
  resume: ConnectWaitsResumer | null,
): void {
  resumeWaits = resume;
}

/**
 * An org's MCP connection was just authorized: resumes Studio's own
 * conversations that sent its link. When there was none, tells every source
 * that waits for it. Never both: until decocms/channels#517 the WhatsApp
 * worker also keeps a wait for the links Studio sends through it, and would
 * start a second run. Never throws (some callers don't await it): a source
 * that fails is logged, and the others still hear.
 */
export async function announceConnected(
  organizationId: string,
  connectionId: string,
  app?: string,
  name?: string,
): Promise<void> {
  try {
    if (await resumeWaits?.({ organizationId, connectionId, app, name })) {
      return;
    }
  } catch (error) {
    console.warn(
      `[channels] conversations waiting for a connection not read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await Promise.all(
    CHANNEL_SOURCES.map(async (source) => {
      try {
        await providerOf(source).onConnected?.(
          organizationId,
          connectionId,
          app,
          name,
        );
      } catch (error) {
        console.warn(
          `[channels] connected notice failed at ${source}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),
  );
}

const CALL_TIMEOUT_MS = 30_000;

/**
 * Runs a bound action at its provider, the same way for every runtime: cut
 * off after 30 s, and a refusal logged in the channel's own words (never the
 * arguments, which carry message content) before its redacted message goes
 * on. A share key's caller sees even less (`sendThroughShareKey`).
 */
export async function runProviderCall(
  provider: ChannelProvider,
  call: Omit<ProviderCall, "signal">,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<unknown> {
  const signal = AbortSignal.timeout(timeoutMs);
  // A provider that doesn't watch the signal is still cut off.
  const timedOut = new Promise<never>((_, reject) => {
    signal.addEventListener(
      "abort",
      () => reject(new Error(`${provider.source} didn't answer in time.`)),
      { once: true },
    );
  });
  try {
    return await Promise.race([
      provider.callTool({ ...call, signal }),
      timedOut,
    ]);
  } catch (error) {
    if (error instanceof ChannelRefusal) {
      console.warn(
        JSON.stringify({
          event: "channels_action_refused",
          source: provider.source,
          tool: call.tool,
          detail: error.detail.slice(0, 500),
        }),
      );
    }
    throw error;
  }
}
