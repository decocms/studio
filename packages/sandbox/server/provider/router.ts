/**
 * One `SandboxProvider` over the configured providers. A new sandbox goes
 * where `EnsureOptions.provider` asks, when that provider is configured and
 * can run it; else `freestyleShare` of new sandboxes go to Freestyle, and the
 * rest to Kubernetes while it has room. An existing one stays where it is.
 * When the chosen provider's ensure fails, the other one gets a try.
 * Handle-only calls go to the provider that owns the handle, because a handle
 * carries no provider tag.
 */

import { createHash } from "node:crypto";
import { retry } from "@decocms/shared/std";
import { ConfigRequestError } from "../daemon-client";
import type { AgentSandboxProvider, SandboxProvider } from "./agent-sandbox";
import type { ClaimPhase } from "./agent-sandbox/lifecycle-types";
import { computeHandle } from "./shared";
import { tagSandboxProvider } from "./shared/provider-tag";
import type {
  EnsureOptions,
  PodTermination,
  ProxyRequestInit,
  Sandbox,
  SandboxId,
  SandboxPlacementReason,
  SandboxProviderKind,
} from "./types";

/** What a host serving `sandbox-api` needs beyond `SandboxProvider`. */
type HostMethods = Pick<
  AgentSandboxProvider,
  "daemonEndpoint" | "listSandboxes" | "listTenantPools"
>;

/** Starts a paused sandbox; only providers that pause (Freestyle) have it. */
interface Wakeable {
  wake?(handle: string): Promise<void>;
}

/** Only providers that keep a sandbox across image releases (Freestyle) have it. */
interface Stalable {
  stale?(handle: string): Promise<boolean>;
}

/** A provider that can answer whether a handle is its own without a claim. */
export type OwningSandboxProvider = SandboxProvider &
  Partial<Pick<HostMethods, "daemonEndpoint" | "listSandboxes">> &
  Wakeable & {
    owns(handle: string): Promise<boolean>;
  };

export interface SandboxProviders {
  kubernetes?: SandboxProvider & Partial<HostMethods>;
  freestyle?: OwningSandboxProvider;
}

export interface SandboxProviderRouterOptions {
  /**
   * Share of new sandboxes, 0 to 1, placed on Freestyle when the caller names
   * no provider. Decided by the handle, so a retry lands where the first try
   * did. Default 0.
   */
  freestyleShare?: number;
  /** Clock for the Kubernetes probe breaker; tests only. */
  now?: () => number;
}

/** Where `handle` falls in [0, 1), the same on every replica. */
export function handleShare(handle: string): number {
  const hex = createHash("sha256").update(handle).digest("hex").slice(0, 8);
  return Number.parseInt(hex, 16) / 2 ** 32;
}

/** In-process record of the provider each recent ensure picked. */
const PICKED_MAX = 5_000;

interface Placement {
  kind: SandboxProviderKind;
  /** Absent when only one provider could take it. */
  reason?: SandboxPlacementReason;
}

const other = (kind: SandboxProviderKind): SandboxProviderKind =>
  kind === "kubernetes" ? "freestyle" : "kubernetes";

const PROBE_FAILURES_TO_OPEN = 3;
const PROBE_OPEN_MS = 30_000;

/**
 * Skips the Kubernetes probes that only steer placement while its API keeps
 * failing. A failed probe already reads as "not there", but an unreachable API
 * fails each one only after a dial timeout (~30s), so every new sandbox waited
 * that long before landing on Freestyle anyway.
 */
class ProbeBreaker {
  private failures = 0;
  private openUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  async probe<T>(fn: () => Promise<T>, onFailure: T): Promise<T> {
    if (this.now() < this.openUntil) return onFailure;
    try {
      const value = await fn();
      this.failures = 0;
      return value;
    } catch {
      this.failures++;
      if (this.failures >= PROBE_FAILURES_TO_OPEN) {
        this.openUntil = this.now() + PROBE_OPEN_MS;
      }
      return onFailure;
    }
  }
}

/**
 * Whether a Kubernetes claim that never becomes ready should move to Freestyle
 * instead of being recreated in place. A recreate repeats whatever kept the
 * first pod from starting (an eviction for disk, a pod that never schedules),
 * so it only makes sense where Kubernetes was asked for: an explicit request,
 * a non-default image, or a Freestyle outage keep it.
 */
function movesWhenStuck(placed: Placement): boolean {
  return (
    placed.kind === "kubernetes" &&
    (placed.reason === "existing" || placed.reason === "split")
  );
}

/** Errors the other provider would repeat, or that already have a retry path (the 401 re-auth). */
function repeatsElsewhere(err: unknown): boolean {
  return err instanceof ConfigRequestError;
}

export class SandboxProviderRouter implements SandboxProvider {
  private readonly picked = new Map<string, SandboxProviderKind>();

  /**
   * Handles whose sandbox on this provider outlived a fallback because its
   * delete failed. Retried when `place` next sees the handle.
   *
   * ponytail: in-process, lost on restart; Freestyle's autoDeleteSeconds
   * reclaims a stray paused VM anyway, only later.
   */
  private readonly strays = new Map<string, SandboxProviderKind>();

  /**
   * The latest ensure per handle. Placement reads what exists, so two at once
   * each found nothing and put one sandbox on each provider.
   *
   * ponytail: in-process; replicas would need the state store's lock.
   */
  private readonly ensuring = new Map<string, Promise<unknown>>();

  private readonly freestyleShare: number;

  private readonly kubernetesProbe: ProbeBreaker;

  constructor(
    readonly providers: SandboxProviders,
    opts: SandboxProviderRouterOptions = {},
  ) {
    this.kubernetesProbe = new ProbeBreaker(opts.now);
    if (!providers.kubernetes && !providers.freestyle) {
      throw new Error("SandboxProviderRouter needs at least one provider");
    }
    this.freestyleShare = Math.min(1, Math.max(0, opts.freestyleShare ?? 0));
  }

  private get(kind: SandboxProviderKind): SandboxProvider {
    const provider = this.providers[kind];
    if (!provider)
      throw new Error(`sandbox provider ${kind} is not configured`);
    return provider;
  }

  private remember(handle: string, kind: SandboxProviderKind): void {
    this.picked.delete(handle);
    if (this.picked.size >= PICKED_MAX) {
      const oldest = this.picked.keys().next();
      if (!oldest.done) this.picked.delete(oldest.value);
    }
    this.picked.set(handle, kind);
  }

  /** Who serves an existing handle. Kubernetes is the fallback: it has no cheap ownership check. */
  async providerOf(handle: string): Promise<SandboxProviderKind> {
    const { kubernetes, freestyle } = this.providers;
    if (!freestyle) return "kubernetes";
    if (!kubernetes) return "freestyle";
    const picked = this.picked.get(handle);
    if (picked) return picked;
    // During a Freestyle outage a Freestyle handle gets Kubernetes' 404, which
    // it would get anyway; a Kubernetes handle keeps working.
    const owned = await freestyle.owns(handle).catch(() => false);
    return owned ? "freestyle" : "kubernetes";
  }

  private async owner(handle: string): Promise<SandboxProvider> {
    return this.get(await this.providerOf(handle));
  }

  /**
   * `owns` with a few quick retries: most failures are blips, not outages.
   * `null` means Freestyle could not answer at all.
   */
  private async ownsFreestyle(
    freestyle: OwningSandboxProvider,
    handle: string,
  ): Promise<boolean | null> {
    try {
      return await retry(() => freestyle.owns(handle), {
        maxAttempts: 3,
        minTimeout: 200,
        maxTimeout: 800,
        jitter: 0,
      });
    } catch {
      return null;
    }
  }

  /** Where `ensure` puts this sandbox, and why. */
  async place(handle: string, opts: EnsureOptions): Promise<Placement> {
    const { kubernetes, freestyle } = this.providers;
    // Only the default image is built for Freestyle; Android always runs on Kubernetes.
    const image = opts.sandboxImage ?? "default";
    if (image !== "default") {
      if (!kubernetes) {
        throw new Error(`sandbox image ${image} needs the kubernetes provider`);
      }
      return { kind: "kubernetes", reason: freestyle ? "image" : undefined };
    }
    if (!kubernetes) return { kind: "freestyle" };
    if (!freestyle) return { kind: "kubernetes" };
    // A copy a fallback left behind is not the sandbox, whatever it answers.
    const stray = this.strays.get(handle);
    if (stray) this.retire(stray, handle);
    // Kubernetes first, so a Freestyle outage never touches its sandboxes.
    if (
      stray !== "kubernetes" &&
      (await this.kubernetesProbe.probe(() => kubernetes.alive(handle), false))
    ) {
      return { kind: "kubernetes", reason: "existing" };
    }
    const owned =
      stray === "freestyle"
        ? false
        : await this.ownsFreestyle(freestyle, handle);
    if (owned) return { kind: "freestyle", reason: "existing" };
    if (owned === null) {
      // This router already placed the handle on Freestyle, so an owns()
      // error is an outage blip, not proof the sandbox is gone. Stay put:
      // ensure on Freestyle fails retryable and the caller tries again,
      // instead of cloning fresh on Kubernetes and orphaning the VM.
      if (this.picked.get(handle) === "freestyle") {
        return { kind: "freestyle", reason: "existing" };
      }
      return { kind: "kubernetes", reason: "freestyle-unavailable" };
    }
    if (opts.provider) return { kind: opts.provider, reason: "requested" };
    if (handleShare(handle) < this.freestyleShare) {
      return { kind: "freestyle", reason: "split" };
    }
    const roomy = await this.kubernetesProbe.probe(
      () => kubernetes.hasSchedulableCapacity(),
      false,
    );
    return roomy
      ? { kind: "kubernetes", reason: "split" }
      : { kind: "freestyle", reason: "capacity" };
  }

  async ensure(id: SandboxId, opts: EnsureOptions = {}): Promise<Sandbox> {
    const handle = computeHandle(id);
    const run = (this.ensuring.get(handle) ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.ensureOne(handle, id, opts));
    this.ensuring.set(handle, run);
    try {
      return await run;
    } finally {
      if (this.ensuring.get(handle) === run) this.ensuring.delete(handle);
    }
  }

  private async ensureOne(
    handle: string,
    id: SandboxId,
    opts: EnsureOptions,
  ): Promise<Sandbox> {
    const { provider: _requested, ...rest } = opts;
    const placed = await this.place(handle, opts);
    console.log(
      `[SandboxProviderRouter] place ${handle} on ${placed.kind} (${placed.reason ?? "sole"})`,
    );
    this.remember(handle, placed.kind);
    // A new sandbox on the stray's provider replaces it; stop deleting it.
    if (this.strays.get(handle) === placed.kind) this.strays.delete(handle);
    let failure: unknown;
    try {
      const sandbox = await this.get(placed.kind).ensure(
        id,
        movesWhenStuck(placed) ? { ...rest, onStuckClaim: "fail" } : rest,
      );
      return placed.reason
        ? { ...sandbox, placement: { reason: placed.reason } }
        : sandbox;
    } catch (err) {
      failure = tagSandboxProvider(err, placed.kind);
    }
    const fallback = other(placed.kind);
    // Freestyle never falls back to Kubernetes: a cold pod is slower than the
    // retry, and the turn would run on a different sandbox than the preview's.
    if (
      !placed.reason ||
      placed.reason === "image" ||
      placed.kind === "freestyle" ||
      repeatsElsewhere(failure)
    ) {
      throw failure;
    }
    console.warn(
      `[SandboxProviderRouter] ensure ${handle} failed on ${placed.kind}, trying ${fallback}:`,
      failure instanceof Error ? failure.message : String(failure),
    );
    this.remember(handle, fallback);
    let sandbox: Sandbox;
    try {
      sandbox = await this.get(fallback).ensure(id, rest);
    } catch (err) {
      this.picked.delete(handle);
      throw tagSandboxProvider(err, fallback);
    }
    console.log(
      `[SandboxProviderRouter] place ${handle} on ${fallback} (fallback from ${placed.kind})`,
    );
    // A resumed sandbox moved and the new one cloned the same branch. One
    // owner per handle; a Freestyle VM whose sync fails is detached, not deleted.
    if (placed.reason === "existing") this.retire(placed.kind, handle);
    return {
      ...sandbox,
      placement: { reason: "fallback", fallbackFrom: placed.kind },
    };
  }

  /** Delete the sandbox a fallback left behind on `kind`, in the background. */
  private retire(kind: SandboxProviderKind, handle: string): void {
    this.strays.set(handle, kind);
    void retry(
      async () => {
        if (this.strays.get(handle) === kind)
          await this.get(kind).delete(handle);
      },
      { maxAttempts: 3 },
    )
      .then(() => {
        if (this.strays.get(handle) === kind) this.strays.delete(handle);
      })
      .catch((err: unknown) =>
        console.warn(
          `[SandboxProviderRouter] delete of ${kind} sandbox ${handle} after fallback failed:`,
          err instanceof Error ? err.message : String(err),
        ),
      );
  }

  async delete(handle: string): Promise<void> {
    const stray = this.strays.get(handle);
    this.strays.delete(handle);
    await Promise.all([
      (await this.owner(handle)).delete(handle),
      stray &&
        this.get(stray)
          .delete(handle)
          .catch(() => {}),
    ]);
    this.picked.delete(handle);
  }

  async lastTermination(handle: string): Promise<PodTermination | null> {
    return (await this.owner(handle)).lastTermination(handle);
  }

  async alive(handle: string): Promise<boolean> {
    return (await this.owner(handle)).alive(handle);
  }

  async stale(handle: string): Promise<boolean> {
    const owner: SandboxProvider & Stalable = await this.owner(handle);
    return (await owner.stale?.(handle)) ?? false;
  }

  async *watchClaimLifecycle(
    handle: string,
    signal?: AbortSignal,
  ): AsyncGenerator<ClaimPhase, void, unknown> {
    yield* (await this.owner(handle)).watchClaimLifecycle(handle, signal);
  }

  /** Room anywhere: an ensure without room on Kubernetes lands on Freestyle. */
  async hasSchedulableCapacity(): Promise<boolean> {
    const { kubernetes, freestyle } = this.providers;
    if (!kubernetes || freestyle) return true;
    return kubernetes.hasSchedulableCapacity();
  }

  async getPreviewUrl(handle: string): Promise<string | null> {
    return (await this.owner(handle)).getPreviewUrl(handle);
  }

  async proxyDaemonRequest(
    handle: string,
    path: string,
    init: ProxyRequestInit,
  ): Promise<Response> {
    return (await this.owner(handle)).proxyDaemonRequest(handle, path, init);
  }

  async adoptLiveClaim(id: SandboxId, handle: string): Promise<boolean> {
    return (await this.owner(handle)).adoptLiveClaim(id, handle);
  }

  async resolvePreviewUpstreamUrl(handle: string): Promise<string | null> {
    return (await this.owner(handle)).resolvePreviewUpstreamUrl(handle);
  }

  async proxyPreviewRequest(
    handle: string,
    request: Request,
  ): Promise<Response> {
    return (await this.owner(handle)).proxyPreviewRequest(handle, request);
  }

  async markTenantPoolsDirty(repoUrl: string, ref: string): Promise<string[]> {
    return (
      (await this.providers.kubernetes?.markTenantPoolsDirty(repoUrl, ref)) ??
      []
    );
  }

  async releaseAfter(handle: string, graceMs: number): Promise<void> {
    await (await this.owner(handle)).releaseAfter(handle, graceMs);
  }

  async renewTtl(handle: string): Promise<void> {
    await (await this.owner(handle)).renewTtl(handle);
  }

  /** Starts the sandbox if its provider paused it; a no-op on Kubernetes. */
  async wake(handle: string): Promise<void> {
    const owner: SandboxProvider & Wakeable = await this.owner(handle);
    await owner.wake?.(handle);
  }

  async daemonEndpoint(
    handle: string,
  ): Promise<{ url: string; token: string } | null> {
    const owner = this.providers[await this.providerOf(handle)];
    if (!owner?.daemonEndpoint) {
      throw new Error("sandbox provider has no daemon endpoint to serve");
    }
    return owner.daemonEndpoint(handle);
  }

  /** Freestyle lists only the VMs its retire sweep is about to check. */
  listSandboxes(): ReturnType<HostMethods["listSandboxes"]> {
    return [
      ...(this.providers.kubernetes?.listSandboxes?.() ?? []),
      ...(this.providers.freestyle?.listSandboxes?.() ?? []),
    ];
  }

  listTenantPools(): ReturnType<HostMethods["listTenantPools"]> {
    return this.providers.kubernetes?.listTenantPools?.() ?? [];
  }

  close(): void {
    this.providers.kubernetes?.close();
    this.providers.freestyle?.close();
    this.picked.clear();
    this.strays.clear();
  }
}
