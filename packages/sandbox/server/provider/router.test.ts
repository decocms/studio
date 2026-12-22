import { describe, expect, spyOn, test } from "bun:test";
import { sleep } from "@decocms/shared/std";
import { FreestyleApiError } from "freestyle";
import { ConfigRequestError } from "../daemon-client";
import type { SandboxProvider } from "./agent-sandbox";
import { SandboxClaimStuckError } from "./agent-sandbox/constants";
import {
  handleShare,
  type OwningSandboxProvider,
  SandboxProviderRouter,
} from "./router";
import { sandboxProviderOfError } from "./shared/provider-tag";
import { computeHandle } from "./shared";
import type { EnsureOptions } from "./types";

const ID = { userId: "u1", projectRef: "agent:org:vmcp:feature-x" };
const HANDLE = computeHandle(ID);

async function kindOf(
  router: SandboxProviderRouter,
  handle: string,
  opts: EnsureOptions,
) {
  return (await router.place(handle, opts)).kind;
}

function fake(
  kind: string,
  state: {
    alive?: boolean;
    capacity?: boolean;
    owns?: boolean | Error;
    aliveError?: Error;
    ensureError?: Error;
    pools?: { tenant: string; image: string }[];
  } = {},
) {
  const calls: string[] = [];
  const ensureOpts: EnsureOptions[] = [];
  const provider = {
    calls,
    ensureOpts,
    ensure: async (_id: unknown, opts: EnsureOptions = {}) => {
      calls.push("ensure");
      ensureOpts.push(opts);
      if (state.ensureError) throw state.ensureError;
      return {
        handle: HANDLE,
        workdir: "/app",
        previewUrl: kind,
        warmPoolAdopted: false,
        provider: kind === "fs" ? "freestyle" : "kubernetes",
      };
    },
    alive: async () => {
      calls.push("alive");
      if (state.aliveError) throw state.aliveError;
      return state.alive ?? false;
    },
    hasSchedulableCapacity: async () => {
      calls.push("capacity");
      if (state.aliveError) throw state.aliveError;
      return state.capacity ?? true;
    },
    owns: async () => {
      calls.push("owns");
      if (state.owns instanceof Error) throw state.owns;
      return state.owns ?? false;
    },
    listTenantPools: () => state.pools ?? [],
    delete: async () => {
      calls.push("delete");
    },
    getPreviewUrl: async () => kind,
    close: () => {},
  };
  return provider as unknown as OwningSandboxProvider & {
    calls: string[];
    ensureOpts: EnsureOptions[];
  };
}

describe("SandboxProviderRouter", () => {
  test("lists both providers' sandboxes for the credential push", () => {
    const listing = (handle: string) => ({
      handle,
      tenant: { orgId: "o", userId: "u" },
      repos: [{ repositoryId: "r" }],
      orgFs: false,
    });
    const router = new SandboxProviderRouter({
      kubernetes: Object.assign(fake("k8s"), {
        listSandboxes: () => [listing("pod")],
      }),
      freestyle: Object.assign(fake("fs"), {
        listSandboxes: () => [listing("vm")],
      }),
    });
    expect(router.listSandboxes().map((l) => l.handle)).toEqual(["pod", "vm"]);
    expect(
      new SandboxProviderRouter({ freestyle: fake("fs") }).listSandboxes(),
    ).toEqual([]);
  });

  test("honors the requested provider for a new sandbox", async () => {
    const router = new SandboxProviderRouter({
      kubernetes: fake("k8s"),
      freestyle: fake("fs"),
    });
    const sb = await router.ensure(ID, { provider: "freestyle" });
    expect(sb.previewUrl).toBe("fs");
    // The pick sticks for handle-only calls.
    expect(await router.getPreviewUrl(HANDLE)).toBe("fs");
  });

  test("keeps an existing sandbox where it is", async () => {
    const router = new SandboxProviderRouter({
      kubernetes: fake("k8s", { alive: true }),
      freestyle: fake("fs"),
    });
    expect(await kindOf(router, HANDLE, { provider: "freestyle" })).toBe(
      "kubernetes",
    );
    const owned = new SandboxProviderRouter({
      kubernetes: fake("k8s"),
      freestyle: fake("fs", { owns: true }),
    });
    expect(await kindOf(owned, HANDLE, { provider: "kubernetes" })).toBe(
      "freestyle",
    );
    expect(await owned.getPreviewUrl(HANDLE)).toBe("fs");
  });

  test("falls back when the request cannot be served", async () => {
    const k8sOnly = new SandboxProviderRouter({ kubernetes: fake("k8s") });
    expect(await kindOf(k8sOnly, HANDLE, { provider: "freestyle" })).toBe(
      "kubernetes",
    );
    const fsOnly = new SandboxProviderRouter({ freestyle: fake("fs") });
    expect(await kindOf(fsOnly, HANDLE, { provider: "kubernetes" })).toBe(
      "freestyle",
    );
    const both = new SandboxProviderRouter({
      kubernetes: fake("k8s"),
      freestyle: fake("fs"),
    });
    expect(
      await kindOf(both, HANDLE, {
        provider: "freestyle",
        sandboxImage: "android",
      }),
    ).toBe("kubernetes");
    await expect(
      fsOnly.place(HANDLE, { sandboxImage: "android" }),
    ).rejects.toThrow("needs the kubernetes provider");
  });

  test("defaults to kubernetes while it has room, then freestyle", async () => {
    const roomy = new SandboxProviderRouter({
      kubernetes: fake("k8s"),
      freestyle: fake("fs"),
    });
    expect(await kindOf(roomy, HANDLE, {})).toBe("kubernetes");
    const full = new SandboxProviderRouter({
      kubernetes: fake("k8s", { capacity: false }),
      freestyle: fake("fs"),
    });
    expect(await kindOf(full, HANDLE, {})).toBe("freestyle");
    expect(await full.hasSchedulableCapacity()).toBe(true);
    const fullAlone = new SandboxProviderRouter({
      kubernetes: fake("k8s", { capacity: false }) as SandboxProvider,
    });
    expect(await fullAlone.hasSchedulableCapacity()).toBe(false);
  });

  test("splits new sandboxes by freestyleShare, the same way every time", async () => {
    const share = handleShare(HANDLE);
    const below = new SandboxProviderRouter(
      { kubernetes: fake("k8s"), freestyle: fake("fs") },
      { freestyleShare: Math.min(1, share + 0.01) },
    );
    expect(await kindOf(below, HANDLE, {})).toBe("freestyle");
    const above = new SandboxProviderRouter(
      { kubernetes: fake("k8s"), freestyle: fake("fs") },
      { freestyleShare: Math.max(0, share - 0.01) },
    );
    expect(await kindOf(above, HANDLE, {})).toBe("kubernetes");
    // An explicit request still wins over the split.
    expect(await kindOf(below, HANDLE, { provider: "kubernetes" })).toBe(
      "kubernetes",
    );
    // Roughly half of many handles fall under 0.5.
    const hits = Array.from({ length: 2_000 }, (_, i) =>
      handleShare(`h-${i}`),
    ).filter((x) => x < 0.5).length;
    expect(hits).toBeGreaterThan(900);
    expect(hits).toBeLessThan(1_100);
  });

  test("tags a failed ensure with the provider that ran it", async () => {
    const failing = fake("fs");
    failing.ensure = async () => {
      throw new ConfigRequestError(400, "bad config");
    };
    const router = new SandboxProviderRouter({
      kubernetes: fake("k8s"),
      freestyle: failing,
    });
    const err = await router
      .ensure(ID, { provider: "freestyle" })
      .catch((e: unknown) => e);
    expect(sandboxProviderOfError(err)).toBe("freestyle");
    expect(sandboxProviderOfError(new Error("rephrased", { cause: err }))).toBe(
      "freestyle",
    );
  });

  test("a Freestyle outage leaves Kubernetes sandboxes alone", async () => {
    const down = new Error("freestyle 503");
    const live = new SandboxProviderRouter({
      kubernetes: fake("k8s", { alive: true }),
      freestyle: fake("fs", { owns: down }),
    });
    expect(await live.getPreviewUrl(HANDLE)).toBe("k8s");
    expect(await live.place(HANDLE, {})).toEqual({
      kind: "kubernetes",
      reason: "existing",
    });
    const fresh = new SandboxProviderRouter(
      { kubernetes: fake("k8s"), freestyle: fake("fs", { owns: down }) },
      { freestyleShare: 1 },
    );
    expect(await fresh.place(HANDLE, { provider: "freestyle" })).toEqual({
      kind: "kubernetes",
      reason: "freestyle-unavailable",
    });
  });

  test("a Freestyle owns() blip is retried before calling it an outage", async () => {
    const state: { owns: boolean | Error } = { owns: true };
    const freestyle = fake("fs", state);
    let calls = 0;
    const owns = freestyle.owns.bind(freestyle);
    freestyle.owns = async (handle: string) => {
      calls++;
      if (calls === 1) throw new Error("freestyle 503");
      return owns(handle);
    };
    const router = new SandboxProviderRouter({
      kubernetes: fake("k8s"),
      freestyle,
    });
    expect(await router.place(HANDLE, {})).toEqual({
      kind: "freestyle",
      reason: "existing",
    });
    expect(calls).toBe(2);
  });

  test("an owns() error keeps a sandbox this router placed on Freestyle", async () => {
    const state: { owns: boolean | Error } = { owns: false };
    const freestyle = fake("fs", state);
    const kubernetes = fake("k8s");
    const router = new SandboxProviderRouter({ kubernetes, freestyle });
    // This router places the handle on Freestyle.
    await router.ensure(ID, { provider: "freestyle" });
    // A later owns() outage must not move it to a fresh Kubernetes clone.
    state.owns = new Error("freestyle 503");
    expect(await router.place(HANDLE, {})).toEqual({
      kind: "freestyle",
      reason: "existing",
    });
    expect(kubernetes.calls).not.toContain("ensure");
  });

  test("stops waiting on an unreachable Kubernetes API, and asks again later", async () => {
    let now = 0;
    const kubernetes = fake("k8s", { aliveError: new Error("502 sandbox op") });
    const router = new SandboxProviderRouter(
      { kubernetes, freestyle: fake("fs") },
      { now: () => now },
    );
    const place = (i: number) => kindOf(router, `h-${i}`, {});

    // Each failed placement probes alive and capacity; three failures open it.
    expect(await place(0)).toBe("freestyle");
    expect(await place(1)).toBe("freestyle");
    kubernetes.calls.length = 0;
    expect(await place(2)).toBe("freestyle");
    expect(kubernetes.calls).toEqual([]);

    now += 30_000;
    expect(await place(3)).toBe("freestyle");
    expect(kubernetes.calls).toContain("alive");
  });

  test("a live Kubernetes sandbox is found again once its API answers", async () => {
    let now = 0;
    const state: { alive: boolean; aliveError?: Error } = {
      alive: true,
      aliveError: new Error("502 sandbox op"),
    };
    const router = new SandboxProviderRouter(
      { kubernetes: fake("k8s", state), freestyle: fake("fs") },
      { now: () => now },
    );
    for (let i = 0; i < 3; i++) await kindOf(router, HANDLE, {});
    state.aliveError = undefined;
    now += 30_000;
    expect(await kindOf(router, HANDLE, {})).toBe("kubernetes");
  });

  test("a live Kubernetes sandbox is placed without asking Freestyle", async () => {
    const freestyle = fake("fs");
    const router = new SandboxProviderRouter({
      kubernetes: fake("k8s", { alive: true }),
      freestyle,
    });
    await router.place(HANDLE, {});
    expect(freestyle.calls).not.toContain("owns");
  });

  test("places an org with a tenant warm pool by the split too", async () => {
    const router = new SandboxProviderRouter(
      {
        kubernetes: fake("k8s", {
          pools: [{ tenant: "org-1", image: "default" }],
        }),
        freestyle: fake("fs"),
      },
      { freestyleShare: 1 },
    );
    const tenant = { orgId: "org-1", userId: "u1" };
    expect(await router.place(HANDLE, { tenant })).toEqual({
      kind: "freestyle",
      reason: "split",
    });
  });

  test("a failed Freestyle ensure never moves to Kubernetes", async () => {
    const kubernetes = fake("k8s");
    const router = new SandboxProviderRouter({
      kubernetes,
      freestyle: fake("fs", {
        ensureError: new FreestyleApiError(429, { code: "RATE_LIMITED" }),
      }),
    });
    await expect(
      router.ensure(ID, { provider: "freestyle" }),
    ).rejects.toBeInstanceOf(FreestyleApiError);
    expect(kubernetes.calls).not.toContain("ensure");
  });

  test("falls back to Freestyle when Kubernetes has no capacity", async () => {
    const router = new SandboxProviderRouter({
      kubernetes: fake("k8s", {
        ensureError: new Error("no capacity to schedule sandbox"),
      }),
      freestyle: fake("fs"),
    });
    const sb = await router.ensure(ID, {});
    expect(sb.provider).toBe("freestyle");
    expect(sb.placement?.fallbackFrom).toBe("kubernetes");
  });

  test("does not fall back on a config error", async () => {
    const freestyle = fake("fs");
    const router = new SandboxProviderRouter({
      kubernetes: fake("k8s", {
        ensureError: new ConfigRequestError(409, "conflict"),
      }),
      freestyle,
    });
    await expect(router.ensure(ID, {})).rejects.toBeInstanceOf(
      ConfigRequestError,
    );
    expect(freestyle.calls).not.toContain("ensure");
  });

  test("Android never goes to Freestyle, even on failure", async () => {
    const freestyle = fake("fs");
    const router = new SandboxProviderRouter({
      kubernetes: fake("k8s", { ensureError: new Error("claim bind failed") }),
      freestyle,
    });
    await expect(
      router.ensure(ID, { sandboxImage: "android" }),
    ).rejects.toThrow("claim bind failed");
    expect(freestyle.calls).not.toContain("ensure");
  });

  test("a live copy left behind by a fallback does not win the next place", async () => {
    const kubernetes = fake("k8s", {
      alive: true,
      ensureError: new Error("claim bind failed"),
    });
    kubernetes.delete = async () => {
      kubernetes.calls.push("delete");
      throw new Error("kube api down");
    };
    const router = new SandboxProviderRouter({
      kubernetes,
      freestyle: fake("fs", { owns: true }),
    });
    expect((await router.ensure(ID, {})).provider).toBe("freestyle");
    expect(await router.place(HANDLE, {})).toEqual({
      kind: "freestyle",
      reason: "existing",
    });
    expect(kubernetes.calls).toContain("delete");
  });

  test("an existing Kubernetes claim that never becomes ready moves to Freestyle", async () => {
    // The provider deletes the stuck claim and fails instead of recreating it
    // on Kubernetes, where it would get stuck the same way.
    const kubernetes = fake("k8s", {
      alive: true,
      ensureError: new SandboxClaimStuckError(
        `claim ${HANDLE} never became ready`,
      ),
    });
    const freestyle = fake("fs");
    const router = new SandboxProviderRouter(
      { kubernetes, freestyle },
      { freestyleShare: 1 },
    );
    const sb = await router.ensure(ID, {});
    expect(kubernetes.ensureOpts[0]?.onStuckClaim).toBe("fail");
    expect(sb.provider).toBe("freestyle");
    expect(sb.placement).toEqual({
      reason: "fallback",
      fallbackFrom: "kubernetes",
    });
    // Freestyle builds its own sandbox; the hint is for Kubernetes only.
    expect(freestyle.ensureOpts[0]?.onStuckClaim).toBeUndefined();
    await sleep(0);
    expect(kubernetes.calls).toContain("delete");
  });

  test("a claim placed by the split moves too; a requested or Android one is recreated", async () => {
    const share = handleShare(HANDLE);
    const split = fake("k8s");
    await new SandboxProviderRouter(
      { kubernetes: split, freestyle: fake("fs") },
      { freestyleShare: Math.max(0, share - 0.01) },
    ).ensure(ID, {});
    expect(split.ensureOpts[0]?.onStuckClaim).toBe("fail");

    const requested = fake("k8s");
    await new SandboxProviderRouter({
      kubernetes: requested,
      freestyle: fake("fs"),
    }).ensure(ID, { provider: "kubernetes" });
    expect(requested.ensureOpts[0]?.onStuckClaim).toBeUndefined();

    const android = fake("k8s", { alive: true });
    await new SandboxProviderRouter({
      kubernetes: android,
      freestyle: fake("fs"),
    }).ensure(ID, { sandboxImage: "android" });
    expect(android.ensureOpts[0]?.onStuckClaim).toBeUndefined();

    const alone = fake("k8s", { alive: true });
    await new SandboxProviderRouter({ kubernetes: alone }).ensure(ID, {});
    expect(alone.ensureOpts[0]?.onStuckClaim).toBeUndefined();
  });

  test("logs each placement with its handle and reason", async () => {
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args) => {
      lines.push(args.join(" "));
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const router = new SandboxProviderRouter(
        {
          kubernetes: fake("k8s", {
            alive: true,
            ensureError: new SandboxClaimStuckError("stuck"),
          }),
          freestyle: fake("fs"),
        },
        { freestyleShare: 1 },
      );
      await router.ensure(ID, {});
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
    expect(lines).toContain(
      `[SandboxProviderRouter] place ${HANDLE} on kubernetes (existing)`,
    );
    expect(lines).toContain(
      `[SandboxProviderRouter] place ${HANDLE} on freestyle (fallback from kubernetes)`,
    );
  });

  test("two ensures for one handle land on one provider", async () => {
    const fsState: { owns?: boolean } = {};
    const freestyle = fake("fs", fsState);
    const create = freestyle.ensure.bind(freestyle);
    freestyle.ensure = async (...args) => {
      await sleep(20);
      fsState.owns = true;
      return create(...args);
    };
    const kubernetes = fake("k8s");
    const router = new SandboxProviderRouter({ kubernetes, freestyle });
    const [a, b] = await Promise.all([
      router.ensure(ID, { provider: "freestyle" }),
      router.ensure(ID, { provider: "kubernetes" }),
    ]);
    expect([a.previewUrl, b.previewUrl]).toEqual(["fs", "fs"]);
    expect(kubernetes.calls).not.toContain("ensure");
  });
});
