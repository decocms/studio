/**
 * A sandbox that goes silent mid-turn, through the real dispatch client, the
 * real sandbox router and Freestyle provider, and real Postgres. Only the two
 * remote ends are played here: Freestyle's API and the daemon inside its VMs.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { FreestyleSandboxProvider } from "@decocms/sandbox/provider/freestyle";
import {
  type OwningSandboxProvider,
  SandboxProviderRouter,
} from "@decocms/sandbox/provider/router";
import type { SandboxProvider } from "@decocms/sandbox/provider/agent-sandbox";
import type { StudioContext } from "@/core/studio-context";
import type { HarnessStreamInput } from "@/harnesses/lib/types";
import { getSettings, setGlobalSettings } from "@/settings";
import { threadBranch } from "@/tools/sandbox/thread-repo";
import {
  buildThreadTestContext,
  type ThreadTestEnv,
} from "@/tools/thread/test-helpers";
import { SandboxDispatchClient } from "./sandbox-dispatch-client";

type Turn = { runId: string; input: Record<string, unknown> };

interface FakeVm {
  id: string;
  slug: string;
  state: "running" | "paused";
  createdAt: string;
  metadata: Record<string, string>;
  frozen: boolean;
  turns: Turn[];
}

const encoder = new TextEncoder();
const frame = (value: object) => encoder.encode(`${JSON.stringify(value)}\n`);

/** What a daemon streams for one turn: all of it, or `lost` partway. */
function turnBody(opts: {
  start: boolean;
  lost?: "silent" | "broken";
}): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (opts.start) {
          controller.enqueue(
            frame({ chunks: [{ type: "start", messageId: "m1" }] }),
          );
        }
        if (opts.lost) return;
        controller.enqueue(frame({ chunks: [{ type: "finish" }], done: true }));
        controller.close();
      },
      pull(controller) {
        if (opts.lost !== "broken") return;
        controller.error(
          new Error("The socket connection was closed unexpectedly."),
        );
      },
    }),
  );
}

/** Freestyle and the daemons in its VMs. The first VM is lost mid-turn. */
function fakeFreestyle(opts: {
  pause: "thaws" | "stays frozen" | "fails" | "hangs";
  startHangs?: boolean;
  lost?: "silent" | "broken";
  /** Whether the lost turn streamed anything first. Default no. */
  progress?: boolean;
}) {
  const vms: FakeVm[] = [];
  const log: string[] = [];
  const bySlug = (slug: string) => vms.find((vm) => vm.slug === slug);
  const ref = (id: string) => {
    const vm = vms.find((one) => one.id === id)!;
    return {
      id,
      data: async () => ({ ...vm, sourceSnapshotSlugAtCreate: "base" }),
      start: async () => {
        log.push(`start ${id}`);
        if (opts.startHangs) await new Promise(() => {});
        vm.state = "running";
      },
      pause: async () => {
        log.push(`pause ${id}`);
        if (opts.pause === "fails") throw new Error("the host did not answer");
        if (opts.pause === "hangs") await new Promise(() => {});
        vm.state = "paused";
        if (opts.pause === "thaws") vm.frozen = false;
      },
      // A frozen guest runs nothing, so its shutdown sync is never confirmed.
      exec: async () => ({ statusCode: vm.frozen ? null : 0, stdout: "" }),
      update: async ({ slug }: { slug: string }) => {
        log.push(`detach ${id}`);
        vm.slug = slug;
      },
      delete: async () => void log.push(`delete ${id}`),
      firewallRules: async () => ({ rules: [{ id: `fw-${id}` }] }),
    };
  };
  const client = {
    vms: {
      snapshots: { get: async () => ({}) },
      // A handle nobody holds: the provider's own lookup reads a 404.
      get: async (slug: string) => bySlug(slug) ?? { metadata: {} },
      ref,
      create: async (create: {
        slug: string;
        metadata: Record<string, string>;
      }) => {
        const id = `vm-${vms.length + 1}`;
        log.push(`create ${id}`);
        vms.push({
          id,
          slug: create.slug,
          state: "running",
          // The run's silence starts long after its VM did.
          createdAt: new Date(
            Date.now() - (vms.length === 0 ? 3_600_000 : 0),
          ).toISOString(),
          metadata: create.metadata,
          frozen: vms.length === 0,
          turns: [],
        });
        return { vm: ref(id) };
      },
    },
    tls: { rules: { list: async () => ({ rules: [] }) } },
    firewall: {
      rules: { delete: async (id: string) => void log.push(`cut ${id}`) },
    },
  };

  const daemon = async (url: URL, init?: RequestInit): Promise<Response> => {
    const vm = bySlug(url.hostname.split(".")[0]!);
    if (!vm) return new Response("no such host", { status: 502 });
    if (url.pathname === "/_sandbox/dispatch") {
      vm.turns.push(JSON.parse(String(init?.body)) as Turn);
      return vm.frozen
        ? turnBody({
            start: opts.progress === true && vm.turns.length === 1,
            lost: opts.lost ?? "silent",
          })
        : turnBody({ start: true });
    }
    return Response.json({});
  };
  return {
    client: client as unknown as NonNullable<
      ConstructorParameters<typeof FreestyleSandboxProvider>[0]["client"]
    >,
    daemon,
    vms,
    log,
  };
}

const PROVIDER_KEY = Symbol.for(
  "decocms.sandbox.lifecycle.agent-sandbox-runner",
);
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
const realSettings = getSettings();

describe("a sandbox that goes silent mid-turn", () => {
  let env: ThreadTestEnv;
  let ctx: StudioContext;
  let provider: SandboxProvider | null = null;
  let n = 0;

  beforeAll(async () => {
    env = await buildThreadTestContext();
    ctx = env.ctx;
    ctx.storage.organizationSettings = { get: async () => null } as never;
    ctx.boundAuth.apiKey.create = (async () => ({ key: "k" })) as never;
    setGlobalSettings({ ...realSettings, agentSandboxEnabled: true });
    // The 90s of silence, and what a pause (60s) or start (120s) may take, at once.
    globalThis.setTimeout = Object.assign(
      (fn: () => void, ms?: number) =>
        realSetTimeout(fn, [60_000, 90_000, 120_000].includes(ms!) ? 20 : ms),
      realSetTimeout,
    ) as typeof setTimeout;
  });

  afterEach(() => {
    provider?.close();
    Reflect.deleteProperty(globalThis, PROVIDER_KEY);
    globalThis.fetch = realFetch;
  });

  afterAll(async () => {
    globalThis.setTimeout = realSetTimeout;
    setGlobalSettings(realSettings);
    await env.close();
  });

  /** One turn on `use`, as dispatch-run starts it. */
  async function runTurn(
    use: SandboxProvider,
    daemon: (url: URL, init?: RequestInit) => Promise<Response>,
  ) {
    provider = use;
    Reflect.set(globalThis, PROVIDER_KEY, use);
    globalThis.fetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        daemon(new URL(String(input)), init),
      { preconnect: realFetch.preconnect },
    );
    const agent = await ctx.storage.virtualMcps.create(env.orgId, env.userId, {
      title: "agent",
      connections: [],
      status: "active",
      pinned: false,
    });
    const thread = await ctx.storage.threads.create({
      id: `thrd_frozen_${++n}`,
      organization_id: env.orgId,
      created_by: env.userId,
      virtual_mcp_id: agent.id,
      harness_id: "claude-code",
      branch: null,
      status: "in_progress",
    });
    const client = new SandboxDispatchClient({
      ctx,
      harnessId: "claude-code",
      virtualMcpId: agent.id,
      branch: threadBranch(thread.id),
      triggerId: undefined,
      fenceToken: "fence",
      credential: { providerId: "anthropic", apiKey: "k" } as never,
      interactive: true,
    });
    const chunks: string[] = [];
    let error: unknown = null;
    try {
      for await (const chunk of client.dispatch({
        threadId: thread.id,
        user: { id: env.userId },
        agent: { instructions: "" },
        models: { thinking: { id: "claude-sonnet-5" } },
        userMessage: { id: "u1", role: "user", parts: [] },
      } as unknown as HarnessStreamInput)) {
        chunks.push(chunk.type);
      }
    } catch (err) {
      error = err;
    }
    return { chunks: chunks.filter((t) => t !== "message-metadata"), error };
  }
  const freestyleOnly = (fake: ReturnType<typeof fakeFreestyle>) =>
    new SandboxProviderRouter({
      freestyle: new FreestyleSandboxProvider({
        apiKey: "k",
        client: fake.client,
        daemonBootTimeoutMs: 50,
      }) as OwningSandboxProvider,
    });

  const instructionsOf = (turn: Turn | undefined) =>
    String((turn?.input.agent as { instructions?: string })?.instructions);

  test("is paused and started from outside, and the same run goes on there", async () => {
    const fake = fakeFreestyle({ pause: "thaws", progress: true });
    const { chunks, error } = await runTurn(freestyleOnly(fake), fake.daemon);

    expect(error).toBeNull();
    expect(chunks).toEqual(["start", "finish"]);
    expect(fake.log).toEqual(["create vm-1", "pause vm-1", "start vm-1"]);
    const [before, after] = fake.vms[0]!.turns;
    // The same run id is what lets the daemon reattach instead of starting over.
    expect(after?.runId).toBe(before!.runId);
    expect(instructionsOf(after)).not.toContain("REPLACED");
  });

  test("silent again after that, it is replaced, and the agent is told", async () => {
    const fake = fakeFreestyle({ pause: "stays frozen" });
    const { chunks, error } = await runTurn(freestyleOnly(fake), fake.daemon);

    expect(error).toBeNull();
    expect(chunks).toEqual(["start", "finish"]);
    expect(fake.log).toEqual([
      "create vm-1",
      "pause vm-1",
      "start vm-1",
      // Off the network and paused before its replacement clones the branch.
      "cut fw-vm-1",
      "detach vm-1",
      "pause vm-1",
      "create vm-2",
    ]);
    expect(fake.vms[0]).toMatchObject({ slug: "", state: "paused" });
    expect(instructionsOf(fake.vms[1]?.turns[0])).toContain("REPLACED");
  });

  test.each(["fails", "hangs"] as const)(
    "a pause that %s does not end the run",
    async (pause) => {
      const fake = fakeFreestyle({ pause });
      const { error } = await runTurn(freestyleOnly(fake), fake.daemon);

      expect(error).toBeNull();
      expect(fake.vms[0]?.turns).toHaveLength(2);
      expect(fake.vms[1]?.turns).toHaveLength(1);
      // Not paused, so being off the network is what keeps it from pushing.
      expect(fake.log).toContain("cut fw-vm-1");
    },
  );

  test("a start that hangs gets the VM replaced, not the run stuck", async () => {
    const fake = fakeFreestyle({ pause: "stays frozen", startHangs: true });
    const { error } = await runTurn(freestyleOnly(fake), fake.daemon);

    expect(error).toBeNull();
    expect(fake.vms[1]?.turns).toHaveLength(1);
  });

  test("a broken stream is not silence: same VM, no extra attempt", async () => {
    const fake = fakeFreestyle({ pause: "thaws", lost: "broken" });
    const { error } = await runTurn(freestyleOnly(fake), fake.daemon);

    expect(String(error)).toContain("stream broke mid-run");
    expect(fake.vms[0]?.turns).toHaveLength(2);
    expect(fake.log).toEqual(["create vm-1"]);
  });

  test("a provider that restarts nothing gets no extra attempt", async () => {
    let turns = 0;
    const kubernetes = {
      alive: async () => true,
      hasSchedulableCapacity: async () => true,
      lastTermination: async () => null,
      renewTtl: async () => {},
      close: () => {},
      ensure: async () => ({
        handle: "pod",
        workdir: "/app",
        previewUrl: null,
        warmPoolAdopted: false,
        provider: "kubernetes",
      }),
      proxyDaemonRequest: async (_handle: string, path: string) => {
        if (path !== "/_sandbox/dispatch") return Response.json({});
        turns++;
        return turnBody({ start: false, lost: "silent" });
      },
    } as unknown as SandboxProvider;
    const { error } = await runTurn(
      new SandboxProviderRouter({ kubernetes }),
      async () => new Response(null, { status: 502 }),
    );

    expect(String(error)).toContain("no output from the sandbox for 90s");
    expect(turns).toBe(2);
  });
});
