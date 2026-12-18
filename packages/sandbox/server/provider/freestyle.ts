/**
 * `SandboxProvider` on Freestyle VMs (https://freestyle.sh). Each sandbox is
 * one VM running the same `studio-sandbox-go` image a pod runs, under Docker,
 * with the daemon's port published at `https://<handle>.<domainSuffix>`.
 *
 * The VM is the whole state: its slug is the handle and its metadata holds the
 * daemon bearer, so any Studio replica can find a sandbox without a database.
 * An idle VM is paused, and traffic to its domain resumes it. Freestyle deletes
 * one paused for `autoDeleteSeconds` without a shutdown sync, so shortly before
 * that the retire sweep deletes it only if nothing on it is missing from git.
 */

import { createHash, createHmac, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import {
  type Attributes,
  type Meter,
  type Span,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import {
  type CreateVmOptions,
  Freestyle,
  FreestyleApiError,
  type Vm,
} from "freestyle";
import { appHostLabel } from "@decocms/shared/app-preview-host";
import { isSyntheticBranch } from "@decocms/shared/is-synthetic-branch";
import { VM_SIZES, type VmSize } from "@decocms/shared/runtime-defaults";
import { retry, sleep } from "@decocms/shared/std";
import pkg from "../../package.json" with { type: "json" };
import {
  ConfigRequestError,
  postConfig,
  postOrgFsConfig,
} from "../daemon-client";
import type { SandboxProvider } from "./agent-sandbox";
import type { ClaimPhase } from "./agent-sandbox/lifecycle-types";
import { normalizeRepoUrl } from "./agent-sandbox/tenant-pools";
import { repoIdentityOf } from "./pushed-credentials";
import type {
  RepoSnapshotPointer,
  RepoSnapshotRef,
  RepoSnapshotStore,
} from "./repo-snapshot-store";
import type { RepoIdentity } from "./sandbox-api";
import {
  buildConfigPayload,
  computeHandle,
  extraAppsPatch,
  gitCredentialRefreshPatch,
  Inflight,
  workloadPackageManager,
} from "./shared";
import {
  type DaemonAddress,
  proxyDaemonWithRetry,
} from "./shared/daemon-proxy";
import { proxyPreview } from "./shared/preview-proxy";
import { daemonProxyTimer, RUNNER_KIND } from "./shared/proxy-metrics";
import type {
  EnsureOptions,
  EnsureRepo,
  PodTermination,
  ProxyRequestInit,
  Sandbox,
  SandboxId,
} from "./types";

const LOG_LABEL = "FreestyleSandboxProvider";
const tracer = trace.getTracer("@decocms/sandbox");

const DAEMON_PORT = 9000;
const WORKDIR = "/app";
const DEFAULT_DEV_PORT = 3000;
const CONTAINER = "sandbox";
const SIDECAR = "orgfs";
/** Track `orgFs.image.tag` in deploy/helm/sandbox-env/values.yaml. */
const DEFAULT_SIDECAR_IMAGE = "ghcr.io/decocms/studio/orgfs-sidecar:0.2.0";
/** Host dirs standing in for the pod's `orgfs-org` and `orgfs-ctl` volumes. */
const HOST_ORG_DIR = "/srv/sandbox/org";
const HOST_CTL_DIR = "/srv/sandbox/orgfs-ctl";
const CTL_DIR = "/run/orgfs";
/** Host file standing in for the pod's `git-signing-key` volume, at the pod's path inside. */
const HOST_SIGNING_KEY = "/srv/sandbox/git-signing-key";
const SIGNING_KEY_FILE = "/run/git-signing/key";
/**
 * fstab, so both come back before Docker restarts the containers after a
 * reboot. The org dir is shared so the sidecar's FUSE mounts reach the
 * sandbox container. The ctl dir is tmpfs: a reboot drops the old
 * status.json with the mounts it lists, and `resume` relays the config anew.
 */
const HOST_SETUP = [
  `mkdir -p ${HOST_ORG_DIR} ${HOST_CTL_DIR}`,
  `grep -q ' ${HOST_ORG_DIR} ' /etc/fstab || printf '%s\\n' '${HOST_ORG_DIR} ${HOST_ORG_DIR} none bind,rshared 0 0' 'tmpfs ${HOST_CTL_DIR} tmpfs uid=1000,gid=1000,mode=0755,size=1m 0 0' >> /etc/fstab`,
  `mountpoint -q ${HOST_ORG_DIR} || mount ${HOST_ORG_DIR}`,
  `mountpoint -q ${HOST_CTL_DIR} || mount ${HOST_CTL_DIR}`,
].join(" && ");
/** Metadata keys; values are capped at 63 chars, which the 48-hex token fits. */
const TOKEN_KEY = "studio-daemon-token";
const ORG_KEY = "studio-org-id";
/** The base snapshot a VM's daemon took its sentinel from, when it forked a repo snapshot. */
const BASE_KEY = "studio-base-snapshot";
const USER_KEY = "studio-user-id";
/** The repo whose clone credential the retire sweep re-mints; see `repoMetadata`. */
const REPOSITORY_KEY = "studio-repository-id";
const CONNECTION_KEY = "studio-connection-id";
const REPO_OWNER_KEY = "studio-repo-owner";
const REPO_NAME_KEY = "studio-repo-name";
/**
 * The Freestyle base a size's base snapshot boots from, and the disk (MiB) it
 * is grown to first. A fork keeps its snapshot's size and a resize only grows,
 * so each size has its own base snapshot and, through it, its own repo
 * snapshots. `medium` boots the platform default, `freestyle/ubuntu`. `small`
 * keeps ubuntu-sm's 2 vCPU and 4 GiB but not its 16 GB disk: the sandbox
 * images take 8 GB of it, and a monorepo install fills the rest.
 */
const FREESTYLE_BASES: Partial<
  Record<VmSize, { snapshotId: string; storageMib: number }>
> = {
  small: { snapshotId: "freestyle/ubuntu-sm", storageMib: 32_768 },
};
/**
 * Grows the root filesystem, and its partition when it has one, to its
 * resized disk, then exits non-zero unless `df` shows at least `minMib`.
 * The resize can take a moment to reach the guest, hence the retries.
 */
const growRootFs = (minMib: number) =>
  [
    'n=$(basename "$(readlink -f /sys/dev/block/$(mountpoint -d /))")',
    "dev=/dev/$n",
    `[ -b "$dev" ] || mknod "$dev" b $(mountpoint -d / | tr : ' ')`,
    "for i in $(seq 1 30); do",
    '  if [ -e /sys/class/block/$n/partition ]; then growpart /dev/$(basename "$(readlink -f /sys/class/block/$n/..)") $(cat /sys/class/block/$n/partition) >/dev/null 2>&1 || true; fi',
    '  case $(findmnt -no FSTYPE /) in ext*) resize2fs "$dev" >/dev/null 2>&1 ;; xfs) xfs_growfs / >/dev/null 2>&1 ;; btrfs) btrfs filesystem resize max / >/dev/null 2>&1 ;; esac',
    "  s=$(df -m --output=size / | tail -1 | tr -d ' ')",
    `  [ "$s" -ge ${minMib} ] && exit 0`,
    "  sleep 2",
    "done",
    `echo "root filesystem is $s MiB, wanted ${minMib}" >&2`,
    "exit 1",
  ].join("\n");

/** The daemon answers within seconds of boot; this bounds a VM that never serves. */
const DAEMON_BOOT_TIMEOUT_MS = 120_000;
const HEALTH_POLL_MS = 500;
/** A fork's daemon is already up; this only waits for its new domain to route. */
const CLAIM_RETRY_MS = 100;
/** Freestyle's API waits for the guest on these, and a frozen one may never answer. */
const PAUSE_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 120_000;
const REBOOT_TIMEOUT_MS = 15_000;
const SHUTDOWN_SYNC_TIMEOUT_MS = 75_000;
/** A stream that outlives a restart by this much (4 keepalives) shows it worked. */
const RESTART_WORKED_MS = 60_000;
/** Each probe crosses the public edge, not a cluster hop. */
const HEALTH_PROBE_TIMEOUT_MS = 5_000;
/** Per attempt: a daemon that just answered /health answers this fast. */
const MARK_IN_USE_TIMEOUT_MS = 2_000;
/** Pulling the image into a fresh VM took ~50s in testing. */
const IMAGE_PULL_TIMEOUT_MS = 300_000;
const LOOKUP_TTL_MS = 5 * 60_000;
/** Short, so a sandbox another replica just created is found soon. */
const MISS_TTL_MS = 10_000;
const LOOKUP_MAX = 5_000;
const WATCH_TIMEOUT_MS = 5 * 60_000;
/** Lookups sit on every uncached handle-only call, Kubernetes ones included. */
const LOOKUP_TIMEOUT_MS = 3_000;
const IDLE_SWEEP_MS = 60_000;
const IDLE_SWEEP_PAGE = 100;
/**
 * Pause a sandbox VM once one run has lasted this long, however busy: a
 * backstop for whatever the daemon's idle clock misses. A turn still going at
 * the cap is cut off; `wake` or `ensure` starts the VM again with a fresh
 * budget.
 *
 * ponytail: a constant, not an option; VMs created before it need a one-off
 * `vm.update({ maxRunSeconds })`.
 */
const MAX_RUN_SECONDS = 3 * 60 * 60;
const RETIRE_SWEEP_MS = 30 * 60_000;
/** How long before Freestyle's auto-delete the retire sweep looks at a VM. */
const RETIRE_MARGIN_MS = 2 * 60 * 60_000;
/** A VM older than this is no longer kept for its unsaved work. */
const KEEP_UNSAVED_MAX_MS = 3 * 24 * 60 * 60_000;
/** Life a re-minted clone token needs for the retire check and the shutdown push. */
const RETIRE_CREDENTIAL_BUFFER_MS = 5 * 60_000;
/**
 * Exits 0 when the sandbox's repo has nothing git's remote lacks: no changed
 * or untracked file, no commit outside a remote-tracking ref or a branch head
 * `ls-remote` lists. A `--depth 1` clone tracks only the branch it cloned, so
 * a branch pushed later has no remote-tracking ref; `ls-remote` covers it.
 * When `ls-remote` fails (an expired push token), the local refs still decide,
 * so a token can't make a clean VM look unsaved. A sandbox with no repository
 * still has the directory, without `.git`, and has nothing to lose. Any other
 * git failure exits non-zero, which keeps the VM.
 */
const NOTHING_UNSAVED = `docker exec ${CONTAINER} sh -c ${shellQuote(
  [
    `cd ${WORKDIR}/repo 2>/dev/null || exit 0`,
    `[ -e .git ] || exit 0`,
    `s=$(git -c safe.directory='*' status --porcelain) || exit 1`,
    `r=$({ git -c safe.directory='*' for-each-ref --format='%(objectname)' refs/remotes; GIT_TERMINAL_PROMPT=0 git -c safe.directory='*' -c credential.helper= -c http.lowSpeedLimit=1 -c http.lowSpeedTime=10 ls-remote --heads origin 2>/dev/null | cut -f1; } | git -c safe.directory='*' cat-file --batch-check='%(objectname) %(objecttype)' | sed -n 's/^\\([0-9a-f]*\\) commit$/^\\1/p')`,
    `c=$(printf '%s\\n' "$r" | git -c safe.directory='*' rev-list --branches --stdin -1) || exit 1`,
    `[ -z "$s" ] && [ -z "$c" ]`,
  ].join("; "),
)}`;
/**
 * Freestyle deletes a repo snapshot nobody forked for this long, which reclaims
 * the ones a newer default-branch head superseded.
 *
 * ponytail: a superseded snapshot lives this long after its last fork, so a repo
 * pushed N times in that window holds up to N; delete the previous one on build
 * if snapshot storage cost shows up.
 */
const REPO_SNAPSHOT_UNUSED_SECONDS = 2 * 24 * 60 * 60;
/** Clone, install and dev boot of a large storefront; past this the build is dropped. */
const REPO_SNAPSHOT_READY_TIMEOUT_MS = 30 * 60_000;
const REPO_SNAPSHOT_POLL_MS = 5_000;
const REPO_SNAPSHOT_RETRY_MS = 60 * 60_000;
/** The guest agent refuses an exec longer than 5 minutes. */
const EXEC_MAX_MS = 290_000;
const REPO_DIR = `${WORKDIR}/repo`;
const CLONE_LOG = `${WORKDIR}/tmp/app/clone`;
/** A fetch of one commit on top of the snapshot's checkout. */
const REFRESH_TIMEOUT_MS = 120_000;
/** The store sits on the create path only while a head's snapshot builds. */
const STORE_TIMEOUT_MS = 2_000;
/**
 * Prints 16 hex of a hash over every tracked lockfile in the checkout, run
 * from inside it. Telemetry compares it across snapshots.
 */
const LOCKFILE_HASH = `git -c "safe.directory=*" ls-files -z -- ${[
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "deno.lock",
]
  .map((name) => `":(glob)**/${name}"`)
  .join(" ")} | xargs -0 -r cat | sha256sum | cut -c1-16`;

export interface FreestyleSandboxProviderOptions {
  /** Allow nested user namespaces inside the VM's sandbox container. Default off. */
  allowUserNamespaces?: boolean;
  apiKey: string;
  /** The sandbox image. Default: the release built from this package's version. */
  image?: string;
  /** The org-fs sidecar image. Default: the chart's `orgFs.image`. */
  orgFsSidecarImage?: string;
  /**
   * What the daemon signs the bot's commits with, as the sandbox-env chart's
   * `commitSigning` does for pods. Unset leaves commits unsigned. The key goes
   * into the base snapshot, so code in any of these sandboxes can read it.
   */
  commitSigning?: { email: string; privateKey: string };
  /**
   * Pause a VM after this long without network activity. Default 2 min: a
   * live run's dispatch heartbeat writes every 15s, so only a VM nobody is
   * using goes this quiet.
   */
  idleTimeoutSeconds?: number;
  /**
   * Also pause a running VM once its daemon has gone this long unused. The
   * idle timeout counts any traffic, so a dev server holding an outbound
   * connection open keeps the VM awake without it. Checked every minute;
   * 0 turns it off. Default 10 min.
   */
  idlePauseMs?: number;
  /**
   * Freestyle deletes a VM after this long without running, with no shutdown
   * sync. Default 4 hours: 95% of follow-ups in a chat arrive within 3, and the
   * retire sweep keeps any VM with unsaved work. A plan that caps it lower
   * gets its cap.
   */
  autoDeleteSeconds?: number;
  /**
   * Whether to run the retire sweep, which deletes a paused VM before
   * Freestyle does only when it holds nothing unsaved. Default on.
   */
  retireSweep?: boolean;
  /** Where daemon ports are published. Default `style.dev`, free on every account. */
  domainSuffix?: string;
  /**
   * A fresh credentialed clone URL for a VM's repo, or null. The retire sweep
   * hands it to the daemon before checking for unsaved work and stopping the
   * VM, since the token the VM was created with has expired by then. Unset,
   * the sweep uses that token, and a check or push that needs one fails.
   */
  mintCloneUrl?: (
    repo: EnsureRepo,
    opts?: { bufferMs?: number; tenant?: EnsureOptions["tenant"] },
  ) => Promise<string | null>;
  /** Records daemon request latency; see `daemonProxyTimer`. */
  meter?: Meter;
  /**
   * Where each repo's last built snapshot is kept for every replica. Without
   * it, a replica only knows the snapshots it built or found itself.
   */
  repoSnapshotStore?: RepoSnapshotStore;
  /** Replaces the API client, for tests. */
  client?: Freestyle;
  /** How long a started VM's daemon gets to answer /health, for tests. */
  daemonBootTimeoutMs?: number;
}

interface Found {
  vm: Vm;
  daemon: DaemonAddress;
}

/**
 * What a new sandbox starts from: the snapshot of the default branch's head
 * (`exact`), the repo's last built snapshot (`previous`), or the base, which
 * clones and installs from nothing (`cold`).
 */
export type SnapshotSource = "exact" | "previous" | "cold";

interface KnownSnapshot {
  slug: string;
  head: string;
  lockfileHash: string | null;
}

interface RepoSnapshotChoice {
  source: SnapshotSource;
  slug: string | null;
  /** Bring the fork's default branch to the remote's head before the claim. */
  refresh: boolean;
  /** The default branch's head, when the remote answered. */
  head: string | null;
  /** The snapshot forked when it was built for another head. */
  previous: KnownSnapshot | null;
  ref: RepoSnapshotRef;
}

/** The repo and default-branch head a snapshot build is for. */
interface RepoSnapshotTarget {
  /** This replica's in-memory key: base, org, repo and install override. */
  key: string;
  ref: RepoSnapshotRef;
  head: string;
}

export class FreestyleSandboxProvider implements SandboxProvider {
  private readonly apiKey: string;
  private readonly freestyle: Freestyle;
  private readonly lookupClient: Freestyle;
  private readonly image: string;
  private readonly sidecarImage: string;
  private readonly allowUserNamespaces: boolean;
  private readonly commitSigning: FreestyleSandboxProviderOptions["commitSigning"];
  private readonly idleTimeoutSeconds: number;
  private readonly idlePauseMs: number;
  private readonly autoDeleteSeconds: number;
  private readonly daemonBootTimeoutMs: number;

  private readonly domainSuffix: string;
  private readonly timeDaemonRequest: ReturnType<typeof daemonProxyTimer>;
  private readonly repoSnapshotStore: RepoSnapshotStore | undefined;
  private readonly inflight = new Inflight<string, Sandbox>();
  private readonly waking = new Inflight<string, void>();
  private readonly snapshotInflight = new Inflight<string, string>();
  /** Snapshots are immutable once built, so one positive lookup is enough. */
  private readonly knownSnapshots = new Set<string>();
  private readonly lookups = new Map<
    string,
    { found: Found | null; at: number }
  >();
  /**
   * When `recover` last restarted each handle's VM.
   * ponytail: per process. Replicas can each restart a VM once; VM metadata
   * would share it.
   */
  private readonly restartedAt = new Map<string, number>();
  private readonly releaseTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly idleSweep: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;
  private readonly retireSweep: ReturnType<typeof setInterval> | null = null;
  private retiring = false;
  private readonly mintCloneUrl: FreestyleSandboxProviderOptions["mintCloneUrl"];
  /**
   * Handle → the VM's tenant and repo, for VMs the retire sweep checks next,
   * listed so a host's credential push covers them before then.
   */
  private readonly retireCandidates = new Map<string, RetireListing>();
  /** Org + repo → the newest repo snapshot known to exist, and the head it was built for. */
  private readonly repoSnapshots = new Map<string, KnownSnapshot>();
  /** Handle → the app domains its VM was last given, so a resume skips the API. */
  private readonly appIngress = new Map<string, string>();
  /** Org + repo with a build running, so a push mid-build waits for it. */
  private readonly repoSnapshotBuilds = new Set<string>();
  /** When a repo's last build failed; a build takes up to 30 min, so not on every ensure. */
  private readonly repoSnapshotFailures = new Map<string, number>();

  constructor(opts: FreestyleSandboxProviderOptions) {
    this.apiKey = opts.apiKey;
    this.freestyle = opts.client ?? new Freestyle({ apiKey: opts.apiKey });
    this.lookupClient =
      opts.client ??
      new Freestyle({
        apiKey: opts.apiKey,
        fetch: Object.assign(
          (input: RequestInfo | URL, init?: RequestInit) =>
            fetch(input, {
              ...init,
              signal: init?.signal
                ? AbortSignal.any([
                    init.signal,
                    AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
                  ])
                : AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
            }),
          { preconnect: fetch.preconnect },
        ),
      });
    this.image =
      opts.image ?? `ghcr.io/decocms/studio/studio-sandbox-go:${pkg.version}`;
    this.sidecarImage = opts.orgFsSidecarImage ?? DEFAULT_SIDECAR_IMAGE;
    this.allowUserNamespaces = opts.allowUserNamespaces ?? false;
    this.commitSigning = opts.commitSigning;
    this.idleTimeoutSeconds = opts.idleTimeoutSeconds ?? 2 * 60;
    this.idlePauseMs = opts.idlePauseMs ?? 10 * 60_000;
    this.autoDeleteSeconds = opts.autoDeleteSeconds ?? 4 * 60 * 60;
    this.daemonBootTimeoutMs =
      opts.daemonBootTimeoutMs ?? DAEMON_BOOT_TIMEOUT_MS;
    this.domainSuffix = opts.domainSuffix ?? "style.dev";
    this.timeDaemonRequest = daemonProxyTimer(opts.meter);
    this.repoSnapshotStore = opts.repoSnapshotStore;
    this.mintCloneUrl = opts.mintCloneUrl;
    if (this.idlePauseMs > 0) {
      this.idleSweep = setInterval(() => void this.pauseIdle(), IDLE_SWEEP_MS);
      this.idleSweep.unref?.();
    }
    if (opts.retireSweep !== false) {
      this.retireSweep = setInterval(
        () => void this.retireIdle(),
        RETIRE_SWEEP_MS,
      );
      this.retireSweep.unref?.();
    }
  }

  /** Whether this handle is a Freestyle sandbox. Cached; see `MISS_TTL_MS`. */
  async owns(handle: string): Promise<boolean> {
    return (await this.find(handle)) !== null;
  }

  // ---- Lookup ---------------------------------------------------------------

  private daemonUrl(handle: string): string {
    return `https://${handle}.${this.domainSuffix}`;
  }

  private async find(
    handle: string,
    opts: { refresh?: boolean } = {},
  ): Promise<Found | null> {
    const hit = this.lookups.get(handle);
    if (
      !opts.refresh &&
      hit &&
      Date.now() - hit.at < (hit.found ? LOOKUP_TTL_MS : MISS_TTL_MS)
    ) {
      return hit.found;
    }
    let found: Found | null = null;
    try {
      const data = await this.lookupClient.vms.get(handle);
      const token = data.metadata[TOKEN_KEY];
      // A VM without our token is someone else's that happens to share the slug.
      if (token) {
        found = {
          vm: this.freestyle.vms.ref(data.id),
          daemon: { url: this.daemonUrl(handle), token },
        };
      }
    } catch (err) {
      if (!(err instanceof FreestyleApiError && err.status === 404)) throw err;
    }
    this.remember(handle, found);
    return found;
  }

  private remember(handle: string, found: Found | null): void {
    this.lookups.delete(handle);
    if (this.lookups.size >= LOOKUP_MAX) {
      const oldest = this.lookups.keys().next();
      if (!oldest.done) this.lookups.delete(oldest.value);
    }
    this.lookups.set(handle, { found, at: Date.now() });
  }

  // ---- Base snapshot --------------------------------------------------------

  /**
   * A snapshot of a VM with both containers RUNNING and the daemon healthy but
   * unclaimed, so a fork resumes a live daemon (Freestyle snapshots memory) and
   * is configured with one request instead of booted. One per image pair.
   */
  /**
   * Build this image's base snapshot now, so the first sandbox after an image
   * bump boots from it instead of waiting on the pull. Never throws.
   */
  async warm(): Promise<void> {
    await this.baseSnapshot().catch((err: unknown) =>
      console.warn(`[${LOG_LABEL}] base snapshot warm failed: ${errMsg(err)}`),
    );
  }

  /** The slug of this image's base snapshot for `size`, built or not. */
  private baseSlug(size: VmSize = "medium"): string {
    const { image, sidecarImage } = this;
    const namespaceMode = this.allowUserNamespaces ? "\nuser-namespaces" : "";
    // In the slug so that setting or rotating the key builds a new snapshot.
    const signing = this.commitSigning
      ? `\nsigning\n${this.commitSigning.email}\n${this.commitSigning.privateKey}`
      : "";
    // Only `small` is in the slug, so `medium` keeps the slug the base had before sizes.
    const from = FREESTYLE_BASES[size];
    const sized = from ? `\nsize:${size}\nstorage:${from.storageMib}` : "";
    return `studio-sandbox-${createHash("sha256").update(`${image}\n${sidecarImage}\nrunning${namespaceMode}${signing}${sized}`).digest("hex").slice(0, 16)}`;
  }

  private baseSnapshot(size: VmSize = "medium"): Promise<string> {
    const { image, sidecarImage } = this;
    const from = FREESTYLE_BASES[size];
    const slug = this.baseSlug(size);
    if (this.knownSnapshots.has(slug)) return Promise.resolve(slug);
    return this.snapshotInflight.run(slug, async () => {
      if (await this.snapshotExists(slug)) {
        this.knownSnapshots.add(slug);
        return slug;
      }
      console.log(`[${LOG_LABEL}] building base snapshot ${slug} for ${image}`);
      const { vm } = await this.freestyle.vms.create({
        ...(from ? { snapshotId: from.snapshotId } : {}),
        ttlSeconds: 1800,
        firewall: {
          rules: [
            { action: "allow", source: {}, destination: { public: true } },
          ],
        },
      });
      try {
        if (from) {
          await vm.resize({ storage: from.storageMib });
          await this.run(
            vm,
            `sudo sh -c ${shellQuote(growRootFs(Math.floor(from.storageMib * 0.9)))}`,
            { timeoutMs: 120_000 },
          );
        }
        await this.run(
          vm,
          `docker pull -q ${shellQuote(image)} && docker pull -q ${shellQuote(sidecarImage)}`,
          { timeoutMs: IMAGE_PULL_TIMEOUT_MS },
        );
        await this.startContainers(vm, this.sentinelToken(slug));
        await this.run(
          vm,
          `for i in $(seq 1 240); do curl -sf -o /dev/null http://127.0.0.1:${DAEMON_PORT}/health && exit 0; sleep 0.5; done; exit 1`,
          { timeoutMs: DAEMON_BOOT_TIMEOUT_MS + 10_000 },
        );
        await vm.snapshot({ slug });
        this.knownSnapshots.add(slug);
      } catch (err) {
        // Another replica took the slug first: theirs serves just as well.
        if (!(await this.snapshotExists(slug))) throw err;
      } finally {
        await vm.delete().catch(() => {});
      }
      return slug;
    });
  }

  /**
   * The bearer the snapshot's daemon boots with. Every fork shares it until its
   * first config rotates it, so it is derived (any replica can compute it) and
   * never stored.
   */
  private sentinelToken(slug: string): string {
    return createHmac("sha256", this.apiKey)
      .update(`daemon-sentinel:${slug}`)
      .digest("hex")
      .slice(0, 48);
  }

  private async startContainers(vm: Vm, token: string): Promise<void> {
    const env: Record<string, string> = {
      DAEMON_TOKEN: token,
      APP_ROOT: WORKDIR,
      PROXY_PORT: String(DAEMON_PORT),
      ORGFS_SIDECAR_CONFIG_PATH: `${CTL_DIR}/config.json`,
      ORGFS_SIDECAR_STATUS_PATH: `${CTL_DIR}/status.json`,
      ...(this.commitSigning && {
        GIT_SIGNING_KEY_FILE: SIGNING_KEY_FILE,
        GIT_SIGNING_KEY_EMAIL: this.commitSigning.email,
      }),
    };
    // Bare `-e NAME` copies each value from the exec's env, keeping values out of the shell line.
    const envFlags = Object.keys(env)
      .map((k) => `-e ${shellQuote(k)}`)
      .join(" ");
    if (this.commitSigning) {
      // Owned by the image's `sandbox` user, which the daemon runs as.
      await this.run(
        vm,
        `printf '%s' "$GIT_SIGNING_KEY" | sudo sh -c 'mkdir -p ${dirname(HOST_SIGNING_KEY)} && umask 377 && cat > ${HOST_SIGNING_KEY} && chown 1000:1000 ${HOST_SIGNING_KEY}'`,
        { env: { GIT_SIGNING_KEY: this.commitSigning.privateKey } },
      );
    }
    const signingKeyMount = this.commitSigning
      ? ` -v ${HOST_SIGNING_KEY}:${SIGNING_KEY_FILE}:ro`
      : "";
    // The sidecar first: it only polls for the config the daemon relays.
    // Its change-feed poll is network activity, which keeps a VM from
    // pausing, so it stops once the daemon has been idle for a minute.
    await this.run(
      vm,
      `sudo sh -c ${shellQuote(HOST_SETUP)} && docker run -d --name ${SIDECAR} --restart=always --privileged --device /dev/fuse -e APP_ROOT=${WORKDIR} -e ORGFS_FEED_IDLE_MS=60000 -v ${HOST_ORG_DIR}:${WORKDIR}/org:rshared -v ${HOST_CTL_DIR}:${CTL_DIR} ${shellQuote(this.sidecarImage)}`,
      { timeoutMs: IMAGE_PULL_TIMEOUT_MS },
    );
    await this.run(
      vm,
      // Codex's read-only sandbox uses bubblewrap inside this per-user VM.
      `docker run -d --name ${CONTAINER} --restart=always${this.allowUserNamespaces ? " --security-opt seccomp=unconfined --security-opt apparmor=unconfined" : ""} -p ${DAEMON_PORT}:${DAEMON_PORT} -v ${HOST_ORG_DIR}:${WORKDIR}/org:rslave -v ${HOST_CTL_DIR}:${CTL_DIR}${signingKeyMount} ${envFlags} ${shellQuote(this.image)}`,
      { env, timeoutMs: IMAGE_PULL_TIMEOUT_MS },
    );
  }

  // ---- Repo snapshots -------------------------------------------------------

  /** Freestyle deleted it; neither this replica nor the store may offer it again. */
  private async forgetRepoSnapshot(
    slug: string,
    ref: RepoSnapshotRef,
  ): Promise<void> {
    for (const [key, known] of this.repoSnapshots) {
      if (known.slug === slug) this.repoSnapshots.delete(key);
    }
    await this.repoSnapshotStore
      ?.forget(ref, slug)
      .catch((err: unknown) =>
        console.warn(
          `[${LOG_LABEL}] forgetting repo snapshot ${slug} failed: ${errMsg(err)}`,
        ),
      );
  }

  /**
   * The repo snapshot a sandbox for `opts.repo` forks, or null for the base.
   * Asked for per ensure (`repoSnapshot`, which Studio sends for every org),
   * keyed by org, repo and the head of the repo's default branch. When that
   * head has no snapshot yet, builds one in the background from this ensure's
   * own credential, and meanwhile picks the repo's previous snapshot when
   * `pickRepoSnapshot` says the fork will still end up on the right code.
   * With `repoSnapshotFallback`, the previous snapshot comes from the store,
   * so a replica that never built one knows it too.
   */
  private async repoSnapshotFor(
    opts: EnsureOptions,
    base: string,
    /** The head lookup, when the caller started it early. */
    prefetched?: Promise<RemoteHead | null>,
  ): Promise<RepoSnapshotChoice | null> {
    const repo = opts.repo;
    if (!opts.repoSnapshot || !repo || !opts.tenant) return null;
    if ((opts.sandboxImage ?? "default") !== "default") return null;
    const repoUrl = normalizeRepoUrl(repo.cloneUrl)?.toLowerCase();
    if (!repoUrl) return null;
    const { orgId } = opts.tenant;
    // An install override builds a different tree from the same commit (one
    // workspace instead of all), so it gets its own snapshot: sharing one with
    // a project on the default install would reinstall on every fork, whichever
    // of the two built it. Appended only when set, so every existing key holds.
    // The stored pointer is per override too.
    const installCommand = opts.workload?.installCommand || null;
    const key = `${base}\n${orgId}\n${repoUrl}${installCommand ? `\ninstall:${installCommand}` : ""}`;
    const known = this.repoSnapshots.get(key) ?? null;
    const ref: RepoSnapshotRef = { orgId, repoUrl, installCommand };
    const remote = await (prefetched ?? lookUpHead(repo.cloneUrl));
    const head = remote?.head ?? null;
    let exact = head && known?.head === head ? known.slug : null;
    if (head && !exact) {
      const slug = `studio-repo-${createHash("sha256").update(`${key}\n${head}`).digest("hex").slice(0, 16)}`;
      // Another replica, or this one before a restart, may have built it.
      if (await this.snapshotExists(slug).catch(() => false)) {
        this.repoSnapshots.set(key, { slug, head, lockfileHash: null });
        exact = slug;
      } else {
        this.startRepoSnapshotBuild(opts, repo, base, slug, {
          key,
          ref,
          head,
        });
      }
    }
    const fallback = opts.repoSnapshotFallback === true;
    const previous =
      !exact && fallback
        ? ((await this.storedRepoSnapshot(ref, base)) ?? known)
        : known;
    const pick = pickRepoSnapshot({
      head,
      defaultBranch: remote?.defaultBranch ?? null,
      branch: repo.branch,
      exact,
      previous,
      fallback,
    });
    return {
      ...pick,
      head,
      previous: pick.source === "previous" ? previous : null,
      ref,
    };
  }

  private startRepoSnapshotBuild(
    opts: EnsureOptions,
    repo: NonNullable<EnsureOptions["repo"]>,
    base: string,
    slug: string,
    target: RepoSnapshotTarget,
  ): void {
    const { key, head } = target;
    const { repoUrl } = target.ref;
    const failedAt = this.repoSnapshotFailures.get(key) ?? 0;
    // A harness run has no dev server to snapshot; it only forks one.
    if (
      opts.cloneOnly ||
      this.repoSnapshotBuilds.has(key) ||
      Date.now() - failedAt <= REPO_SNAPSHOT_RETRY_MS
    ) {
      return;
    }
    this.repoSnapshotBuilds.add(key);
    console.log(`[${LOG_LABEL}] ${repoUrl} is at ${head}; building ${slug}`);
    void this.buildRepoSnapshot(opts, repo, base, slug, target)
      .catch((err: unknown) => {
        this.repoSnapshotFailures.set(key, Date.now());
        console.warn(
          `[${LOG_LABEL}] repo snapshot ${slug} for ${repoUrl} failed: ${errMsg(err)}`,
        );
      })
      .finally(() => this.repoSnapshotBuilds.delete(key));
  }

  /** The store's pointer, when it was built on this base; null on any failure. */
  private async storedRepoSnapshot(
    ref: RepoSnapshotRef,
    base: string,
  ): Promise<KnownSnapshot | null> {
    if (!this.repoSnapshotStore) return null;
    try {
      const pointer = await Promise.race([
        this.repoSnapshotStore.get(ref),
        sleep(STORE_TIMEOUT_MS).then(() => {
          throw new Error(`no answer in ${STORE_TIMEOUT_MS}ms`);
        }),
      ]);
      if (!pointer || pointer.baseSnapshot !== base) return null;
      return {
        slug: pointer.slug,
        head: pointer.head,
        lockfileHash: pointer.lockfileHash,
      };
    } catch (err) {
      console.warn(
        `[${LOG_LABEL}] reading the last repo snapshot failed: ${errMsg(err)}`,
      );
      return null;
    }
  }

  /** Remembers a snapshot this replica just built, here and in the store. */
  private async recordRepoSnapshot(
    target: RepoSnapshotTarget,
    pointer: RepoSnapshotPointer,
  ): Promise<void> {
    this.repoSnapshots.set(target.key, {
      slug: pointer.slug,
      head: pointer.head,
      lockfileHash: pointer.lockfileHash,
    });
    await this.repoSnapshotStore
      ?.put(target.ref, pointer)
      .catch((err: unknown) =>
        console.warn(
          `[${LOG_LABEL}] recording repo snapshot ${pointer.slug} failed: ${errMsg(err)}`,
        ),
      );
  }

  /**
   * Moves a fork of an older snapshot to the remote's head of the branch the
   * snapshot has checked out, its default one, before the claim. The claim then
   * re-reads HEAD, finds it moved and reinstalls on top of the snapshot's
   * node_modules. The credential travels in the exec's env; the daemon writes
   * it to `origin` at the claim anyway. Returns the new lockfile hash.
   */
  private async refreshFork(vm: Vm, cloneUrl: string): Promise<string | null> {
    const script = [
      "set -e",
      `cd ${REPO_DIR}`,
      `b=$(git -c "safe.directory=*" symbolic-ref --short HEAD)`,
      `git -c "safe.directory=*" -c credential.helper= -c http.lowSpeedLimit=1 -c http.lowSpeedTime=30 fetch -q --depth 1 "$GIT_URL" "+refs/heads/$b:refs/remotes/origin/$b"`,
      `git -c "safe.directory=*" reset -q --hard "refs/remotes/origin/$b"`,
      "rm -f .git/FETCH_HEAD",
      LOCKFILE_HASH,
    ].join("\n");
    const out = await this.run(
      vm,
      `docker exec -e GIT_URL -e GIT_TERMINAL_PROMPT=0 ${CONTAINER} sh -c ${shellQuote(script)}`,
      { env: { GIT_URL: cloneUrl }, timeoutMs: REFRESH_TIMEOUT_MS },
    );
    return lockfileHashOf(out);
  }

  /**
   * Fork the base, configure its daemon the way a Kubernetes pool pod is (on
   * the sentinel, no user), wait until the dev server serves, then snapshot.
   * The fork's daemon keeps the base's sentinel, so a sandbox forked from this
   * one claims it exactly as it would a base fork.
   *
   * ⚠️ SECURITY: the snapshot outlives the credentials it was built with, so
   * they are taken off `origin` and out of the daemon's config first, and the
   * build fails closed if one is still anywhere on disk. Memory is snapshotted
   * too, so freed heap may still hold them; only the same org's sandboxes for
   * the same repo fork it, and each of those is handed the same credentials.
   */
  private buildRepoSnapshot(
    opts: EnsureOptions,
    repo: NonNullable<EnsureOptions["repo"]>,
    base: string,
    slug: string,
    target: RepoSnapshotTarget,
  ): Promise<string> {
    return this.snapshotInflight.run(slug, async () => {
      if (await this.snapshotExists(slug)) return slug;
      const { cloneUrl } = repo;
      const submodules = repo.submoduleCredentials ?? [];
      console.log(`[${LOG_LABEL}] building repo snapshot ${slug}`);
      // The default branch, no user and no extra repos: the daemon stays
      // unclaimed, like a Kubernetes pool pod, and each fork checks out its own.
      const payload = (url: string, credentials: typeof submodules) =>
        this.configPayload({
          workload: opts.workload,
          repo: {
            cloneUrl: url,
            userName: "",
            userEmail: "",
            submoduleCredentials: credentials,
          },
        }) ?? {};
      const sentinel = this.sentinelToken(base);
      const { vm } = await this.freestyle.vms.create({
        snapshotId: base,
        ttlSeconds: (REPO_SNAPSHOT_READY_TIMEOUT_MS + 10 * 60_000) / 1000,
        firewall: {
          rules: [
            { action: "allow", source: {}, destination: { public: true } },
          ],
        },
      });
      try {
        await this.postConfigInVm(vm, sentinel, payload(cloneUrl, submodules));
        await this.waitUntilServing(vm);
        // Install can rewrite tracked files (a lockfile); a fork's branch
        // checkout refuses a dirty tree, and nobody's work is in this one.
        await this.run(
          vm,
          `docker exec ${CONTAINER} git -c safe.directory='*' -C ${REPO_DIR} reset -q --hard HEAD`,
        );
        // The daemon cloned whatever the default branch held by then, which
        // may be past `target.head`.
        const built = await this.run(
          vm,
          `docker exec ${CONTAINER} sh -c ${shellQuote(`cd ${REPO_DIR} && git -c "safe.directory=*" rev-parse HEAD && ${LOCKFILE_HASH}`)}`,
        ).catch(() => "");
        const builtHead = /^[0-9a-f]{40}$/m.exec(built)?.[0] ?? target.head;
        const bare = withoutCredentials(cloneUrl);
        // An empty list clears them; an absent one would keep them.
        await this.postConfigInVm(vm, sentinel, payload(bare, []));
        await this.run(
          vm,
          `docker exec ${CONTAINER} git -c safe.directory='*' -C ${REPO_DIR} remote set-url origin "$ORIGIN_URL"`,
          { env: { ORIGIN_URL: bare } },
        );
        // The daemon's clone log records the credentialed URL.
        await this.run(vm, `docker exec -u 0 ${CONTAINER} rm -f ${CLONE_LOG}`);
        const secrets = [
          credentialOf(cloneUrl),
          ...submodules.map((s) => s.token),
        ].filter(Boolean);
        if (secrets.length > 0) {
          // Install can write a credentialed git URL anywhere a package
          // manager caches. grep exits 1 for "not found"; a hit (0), an error
          // (2) or a scan that cannot finish fails the build.
          const scan = await this.run(
            vm,
            `docker exec -u 0 -e SECRETS ${CONTAINER} sh -c 'printf "%s\\n" "$SECRETS" > /tmp/.s && grep -rqsF -f /tmp/.s --exclude-dir=objects ${WORKDIR} /home /tmp --exclude=.s; echo "scan=$?"; rm -f /tmp/.s'`,
            { env: { SECRETS: secrets.join("\n") }, timeoutMs: EXEC_MAX_MS },
          );
          if (!scan.includes("scan=1")) {
            throw new Error(
              scan.includes("scan=0")
                ? "a credential survived on disk; not snapshotting"
                : `credential scan did not finish (${scan.trim().slice(-80)}); not snapshotting`,
            );
          }
        }
        await vm.snapshot({
          slug,
          autoDeleteSeconds: REPO_SNAPSHOT_UNUSED_SECONDS,
        });
        await this.recordRepoSnapshot(target, {
          baseSnapshot: base,
          slug,
          head: builtHead,
          lockfileHash: lockfileHashOf(built),
        });
      } catch (err) {
        if (!(await this.snapshotExists(slug))) throw err;
      } finally {
        await vm.delete().catch(() => {});
      }
      return slug;
    });
  }

  /** The body travels in the exec's env, so neither it nor the bearer lands in a shell line. */
  private async postConfigInVm(
    vm: Vm,
    token: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.run(
      vm,
      `curl -sf -o /dev/null -X POST -H "Authorization: Bearer $DAEMON_AUTH" -H 'Content-Type: application/json' --data "$DAEMON_BODY" http://127.0.0.1:${DAEMON_PORT}/_sandbox/config`,
      {
        env: { DAEMON_AUTH: token, DAEMON_BODY: JSON.stringify(payload) },
        timeoutMs: 60_000,
      },
    );
  }

  /** `ready` is the daemon's own verdict that the dev server serves. */
  private async waitUntilServing(vm: Vm): Promise<void> {
    const deadline = Date.now() + REPO_SNAPSHOT_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const health = await this.run(
        vm,
        `curl -sf http://127.0.0.1:${DAEMON_PORT}/health`,
      ).catch(() => "");
      if (/"ready":\s*true/.test(health)) return;
      await sleep(REPO_SNAPSHOT_POLL_MS);
    }
    throw new Error(
      `dev server not serving after ${REPO_SNAPSHOT_READY_TIMEOUT_MS / 60_000} min`,
    );
  }

  private async snapshotExists(slug: string): Promise<boolean> {
    try {
      await this.freestyle.vms.snapshots.get(slug);
      return true;
    } catch (err) {
      if (err instanceof FreestyleApiError && err.status === 404) return false;
      throw err;
    }
  }

  private async run(
    vm: Vm,
    command: string,
    opts: { timeoutMs?: number; env?: Record<string, string> } = {},
  ): Promise<string> {
    const res = await vm.exec({ command, ...opts });
    if (res.statusCode !== 0) {
      throw new Error(
        `${command.split(" ", 2).join(" ")} failed (${res.statusCode ?? "timeout"}): ${(res.stderr || res.stdout || "").slice(-500)}`,
      );
    }
    return res.stdout ?? "";
  }

  // ---- Lifecycle ------------------------------------------------------------

  async ensure(id: SandboxId, opts: EnsureOptions = {}): Promise<Sandbox> {
    const handle = computeHandle(id);
    if (handle.startsWith("s-")) {
      throw new Error(
        `ensure: projectRef has no slug source: ${id.projectRef}`,
      );
    }
    return this.inflight.run(handle, async () => {
      this.cancelRelease(handle);
      let existing = await this.find(handle, { refresh: true });
      let warmPoolAdopted = false;
      let recovered: Sandbox["recovered"] = opts.recover && "replaced";
      if (existing && opts.recover) {
        recovered = await this.recover(handle, existing, opts, opts.recover);
        if (recovered === "replaced") {
          existing = await this.find(handle, { refresh: true });
        }
      }
      if (
        existing &&
        !opts.recover &&
        (await this.pausedOnOldBase(existing, opts.vmSize))
      ) {
        // Resumed, it would keep its old daemon. `delete` pushes unsaved work
        // first, and keeps a VM whose push it cannot confirm.
        await this.delete(handle);
        existing = await this.find(handle, { refresh: true });
      }
      if (!existing) {
        warmPoolAdopted = await this.create(handle, opts);
      } else if (recovered !== "restarted") {
        // `recover` already resumed the VM it restarted.
        await this.resume(handle, existing, opts);
      }
      return {
        handle,
        workdir: WORKDIR,
        previewUrl: this.daemonUrl(handle),
        warmPoolAdopted,
        provider: "freestyle",
        ...(recovered && { recovered }),
      };
    });
  }

  /**
   * A VM that is not running and was booted from another base snapshot than
   * this image's (another image, sidecar or signing key). Only once that base
   * exists, so a failed build never costs the VM its replacement.
   */
  private async pausedOnOldBase(found: Found, size?: VmSize): Promise<boolean> {
    const { state, sourceSnapshotSlugAtCreate, metadata } =
      await found.vm.data();
    const from = metadata?.[BASE_KEY] ?? sourceSnapshotSlugAtCreate;
    // Any size's: a size change alone never replaces a VM.
    const current = VM_SIZES.some((s) => this.baseSlug(s) === from);
    if (state === "running" || !from || current) return false;
    const base = this.baseSlug(size);
    return (
      this.knownSnapshots.has(base) ||
      (await this.snapshotExists(base).catch(() => false))
    );
  }

  /** "replaced" leaves the handle to a newer VM, or to none when `ensure` has to create it. */
  private async recover(
    handle: string,
    found: Found,
    opts: EnsureOptions,
    { step, silentSince }: NonNullable<EnsureOptions["recover"]>,
  ): Promise<NonNullable<Sandbox["recovered"]>> {
    // Another run on the same sandbox already replaced the VM that went silent.
    const { createdAt } = await found.vm.data();
    if (Date.parse(createdAt) > silentSince) return "replaced";
    console.warn(`[${LOG_LABEL}] ${handle} went silent: ${step}`);
    const restartedAt = this.restartedAt.get(handle) ?? silentSince;
    // Another run restarted it since: pausing it again would cut that run off.
    // That comes at least a whole silence later, so 10s of clock skew is safe.
    const restarted = restartedAt - silentSince > 10_000;
    const worked = silentSince - restartedAt > RESTART_WORKED_MS;
    if (step === "restart" || restarted || worked) {
      try {
        // `resume` starts it again. Not paused, it may still answer.
        if (!restarted) await tryPause(handle, found.vm);
        await this.resume(handle, found, opts);
        if (!restarted) {
          if (this.restartedAt.size >= LOOKUP_MAX) this.restartedAt.clear();
          this.restartedAt.set(handle, Date.now());
        }
        return "restarted";
      } catch (err) {
        // The daemon's own refusal means it is not frozen.
        if (err instanceof ConfigRequestError) throw err;
        console.warn(
          `[${LOG_LABEL}] ${handle} did not come back, replacing it: ${errMsg(err)}`,
        );
      }
    }
    await this.delete(handle, { keep: true });
    return "replaced";
  }

  private async resume(
    handle: string,
    found: Found,
    opts: EnsureOptions,
  ): Promise<void> {
    const { state, sourceSnapshotSlugAtCreate, metadata } =
      await found.vm.data();
    if (state !== "running") await within(START_TIMEOUT_MS, found.vm.start());
    await this.waitForDaemon(found.daemon.url).catch(async (err) => {
      // A guest can resume wedged. Rebooted, its daemon comes back on the
      // snapshot's sentinel, which `reclaim` below claims again.
      console.warn(`[${LOG_LABEL}] ${handle}: ${errMsg(err)}; rebooting`);
      await reboot(found.vm);
      await this.waitForDaemon(found.daemon.url);
    });
    // Running isn't proof of a fresh clock: domain traffic resumes a paused VM
    // without counting as use. Only a VM this call started waits for it.
    if (state !== "running") await markInUse(found.daemon);
    else void markInUse(found.daemon);
    // A repo snapshot's daemon still holds its base's sentinel.
    const sentinelSlug = metadata[BASE_KEY] ?? sourceSnapshotSlugAtCreate;
    if (sentinelSlug) {
      await this.reclaim(found, sentinelSlug, opts);
    }
    // A rebooted VM lost its mounts with the tmpfs ctl dir. A mounted sidecar
    // ignores the rewrite, and the daemon takes the fresh token either way.
    if (opts.orgFsConfigJson) {
      await this.relayOrgFsConfig(
        found.daemon.url,
        found.daemon.token,
        opts.orgFsConfigJson,
      );
    }
    const patch = gitCredentialRefreshPatch(opts);
    if (patch) {
      await postConfig(found.daemon.url, found.daemon.token, patch).catch(
        (err) =>
          console.warn(
            `[${LOG_LABEL}] git credential refresh failed: ${errMsg(err)}`,
          ),
      );
    }
    const apps = opts.workload?.apps;
    if (apps) {
      await this.syncAppIngress(handle, found.vm, apps).catch((err) =>
        console.warn(`[${LOG_LABEL}] app ingress sync failed: ${errMsg(err)}`),
      );
      await postConfig(
        found.daemon.url,
        found.daemon.token,
        extraAppsPatch(apps),
      ).catch((err) =>
        console.warn(`[${LOG_LABEL}] apps update failed: ${errMsg(err)}`),
      );
    }
  }

  /** Public hosts of a sandbox's extra apps; the daemon routes them by Host. */
  private appDomains(handle: string, apps: string[]): string[] {
    return apps.map(
      (path) => `${appHostLabel(handle, path)}.${this.domainSuffix}`,
    );
  }

  /**
   * Gives each extra app of a running VM its ingress, and takes it from apps
   * no longer configured.
   */
  private async syncAppIngress(
    handle: string,
    vm: Vm,
    apps: string[],
  ): Promise<void> {
    const wanted = new Set(this.appDomains(handle, apps));
    const key = [...wanted].sort().join(",");
    if (this.appIngress.get(handle) === key) return;
    const appPrefix = `${handle}--`;
    const { rules } = await this.freestyle.tls.rules.list({ vmId: vm.id });
    const have = new Set<string>();
    for (const rule of rules) {
      if (!rule.domain.startsWith(appPrefix)) continue;
      if (wanted.has(rule.domain)) have.add(rule.domain);
      else await this.freestyle.tls.rules.delete(rule.id);
    }
    for (const domain of wanted) {
      if (have.has(domain)) continue;
      await this.freestyle.tls.rules.create({
        action: "allow",
        domain,
        source: { public: true },
        destination: { vmId: vm.id, port: DAEMON_PORT },
      });
    }
    this.appIngress.set(handle, key);
  }

  /**
   * The bearer this VM was claimed with lives in daemon memory. A cold boot
   * (Freestyle restarts a guest it finds wedged) brings the daemon back on the
   * snapshot's sentinel with no config, so every call signed with the VM's own
   * token gets 401. Offer the claim again: a daemon that still holds its token
   * refuses the sentinel. One whose writes hang, while /health still answers, is
   * the wedged guest itself, so reboot it and claim the fresh daemon.
   */
  private async reclaim(
    found: Found,
    snapshotSlug: string,
    opts: EnsureOptions,
  ): Promise<void> {
    const { url, token } = found.daemon;
    const sentinel = this.sentinelToken(snapshotSlug);
    const payload = this.configPayload(opts) ?? {};
    try {
      // A 502 here is the edge not routing yet, same as the org-fs relay, not a refusal.
      await retry(
        () => postConfig(url, sentinel, payload, { rotateToken: token }),
        {
          maxAttempts: 8,
          minTimeout: 250,
          maxTimeout: 4_000,
          isRetriable: (err) =>
            err instanceof ConfigRequestError && err.status === 502,
        },
      );
      console.log(`[${LOG_LABEL}] reclaimed ${url} after a reboot`);
      return;
    } catch (err) {
      if (err instanceof ConfigRequestError) {
        if (err.status === 401) return;
        throw err;
      }
    }
    console.warn(
      `[${LOG_LABEL}] ${url} answers /health but not writes; rebooting`,
    );
    await reboot(found.vm);
    await this.claimDaemon(url, sentinel, token, payload);
  }

  /** True when it forked a repo snapshot: cloned, installed and serving. */
  private async create(handle: string, opts: EnsureOptions): Promise<boolean> {
    if (opts.env && Object.keys(opts.env).length > 0) {
      // The container runs inside the snapshot, before any sandbox exists.
      throw new Error(
        `${LOG_LABEL}: per-sandbox container env is not supported`,
      );
    }
    return tracer.startActiveSpan("sandbox.freestyle.create", async (span) => {
      try {
        return await this.createInSpan(handle, opts, span);
      } catch (err) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: errMsg(err) });
        throw err;
      } finally {
        span.end();
      }
    });
  }

  private async createInSpan(
    handle: string,
    opts: EnsureOptions,
    span: Span,
  ): Promise<boolean> {
    const ms: Record<string, number> = {};
    let last = Date.now();
    const step = (name: string) => {
      ms[name] = Date.now() - last;
      last = Date.now();
    };
    // The head lookup is a network round trip; overlap it with the base's.
    const head =
      opts.repoSnapshot && opts.repo
        ? lookUpHead(opts.repo.cloneUrl)
        : undefined;
    const base = await this.baseSnapshot(opts.vmSize);
    let choice = await this.repoSnapshotFor(opts, base, head);
    step("snapshot");
    const token = randomBytes(24).toString("hex");
    const fork = (from: string | null) =>
      this.createVm({
        snapshotId: from ?? base,
        slug: handle,
        idleTimeoutSeconds: this.idleTimeoutSeconds,
        maxRunSeconds: MAX_RUN_SECONDS,
        metadata: {
          [TOKEN_KEY]: token,
          ...(from ? { [BASE_KEY]: base } : {}),
          ...(opts.tenant
            ? { [ORG_KEY]: opts.tenant.orgId, [USER_KEY]: opts.tenant.userId }
            : {}),
          ...(this.mintCloneUrl ? repoMetadata(opts.repo) : {}),
        },
        firewall: {
          rules: [
            { action: "allow", source: {}, destination: { public: true } },
          ],
        },
        tls: {
          rules: [
            `${handle}.${this.domainSuffix}`,
            ...this.appDomains(handle, opts.workload?.apps ?? []),
          ].map((domain) => ({
            action: "allow" as const,
            domain,
            source: { public: true as const },
            destination: { port: DAEMON_PORT },
          })),
        },
      });
    let downgradedBy: string | null = null;
    let vm: Vm;
    try {
      ({ vm } = await fork(choice?.slug ?? null));
    } catch (err) {
      // Freestyle deleted it (past its autoDelete). Forget it: the lookup now
      // checks the head's snapshot exists and rebuilds it, and this one forks
      // whatever else the lookup offers, or the base.
      const gone = choice?.slug;
      if (!choice || !gone || !isMissingSnapshot(err, gone)) throw err;
      console.warn(`[${LOG_LABEL}] repo snapshot ${gone} is gone`);
      await this.forgetRepoSnapshot(gone, choice.ref);
      choice = await this.repoSnapshotFor(opts, base);
      downgradedBy = "snapshot-gone";
      ({ vm } = await fork(choice?.slug ?? null));
    }
    step("vm-fork");
    let lockfileHash: string | null = null;
    if (choice?.refresh && opts.repo) {
      const { cloneUrl } = opts.repo;
      try {
        lockfileHash = await this.refreshFork(vm, cloneUrl);
      } catch (err) {
        // Stale code under a fresh-looking sandbox is worse than a cold start.
        console.warn(
          `[${LOG_LABEL}] ${handle}: moving ${choice.slug} to the head failed (${redact(errMsg(err), cloneUrl)}); cloning fresh`,
        );
        await vm.delete().catch(() => {});
        choice = { ...choice, source: "cold", slug: null, refresh: false };
        downgradedBy = "refresh-failed";
        ({ vm } = await fork(null));
      }
      step("refresh");
    }
    span.setAttributes(
      snapshotSpanAttributes(choice, {
        fallbackEnabled: opts.repoSnapshotFallback === true,
        lockfileHash,
        downgradedBy,
      }),
    );
    const daemon = { url: this.daemonUrl(handle), token };
    try {
      await this.claimDaemon(
        daemon.url,
        this.sentinelToken(base),
        token,
        this.configPayload(opts) ?? {},
      );
      step("claim");
      if (opts.orgFsConfigJson) {
        await this.relayOrgFsConfig(daemon.url, token, opts.orgFsConfigJson);
      }
      step("orgfs-config");
      console.log(
        `[${LOG_LABEL}] create ${handle} from=${choice?.slug ?? base} source=${choice?.source ?? "none"} ms=${JSON.stringify(ms)}`,
      );
    } catch (err) {
      await vm.delete().catch(() => {});
      this.lookups.delete(handle);
      throw err;
    } finally {
      for (const [name, value] of Object.entries(ms)) {
        span.setAttribute(`sandbox.create.${name}_ms`, value);
      }
    }
    this.remember(handle, { vm, daemon });
    return choice?.slug != null;
  }

  /**
   * Best-effort: a sandbox without org-fs still runs. Freestyle's edge can
   * answer 502 for a moment after a VM starts, even after the daemon took
   * its claim, and a missed relay leaves the turn without `/app/org`.
   */
  private async relayOrgFsConfig(
    url: string,
    token: string,
    configJson: string,
  ): Promise<void> {
    await retry(() => postOrgFsConfig(url, token, configJson), {
      maxAttempts: 8,
      minTimeout: 250,
      maxTimeout: 4_000,
      isRetriable: (err) =>
        err instanceof ConfigRequestError && err.status === 502,
    }).catch((err) => console.warn(`[${LOG_LABEL}] org-fs relay failed`, err));
  }

  /**
   * The fork's first config: swap the snapshot's sentinel bearer for this
   * sandbox's own, retried until the new domain routes. A 401 means an earlier
   * attempt already rotated (its response was lost), so finish with the new one.
   */
  private async claimDaemon(
    url: string,
    sentinel: string,
    token: string,
    payload: Parameters<typeof postConfig>[2],
  ): Promise<void> {
    const deadline = Date.now() + DAEMON_BOOT_TIMEOUT_MS;
    for (;;) {
      try {
        await postConfig(url, sentinel, payload, { rotateToken: token });
        return;
      } catch (err) {
        if (err instanceof ConfigRequestError && err.status === 401) {
          await postConfig(url, token, payload);
          return;
        }
        // The daemon's own verdicts; anything else is the edge not routing yet.
        if (
          err instanceof ConfigRequestError &&
          (err.status === 400 || err.status === 409)
        ) {
          throw err;
        }
        if (Date.now() > deadline) throw err;
        await sleep(CLAIM_RETRY_MS);
      }
    }
  }

  /** A plan that caps autoDelete lower answers 400; omitting it gets the cap. */
  private async createVm(
    opts: Omit<CreateVmOptions, "autoDeleteSeconds">,
  ): ReturnType<Freestyle["vms"]["create"]> {
    try {
      return await this.freestyle.vms.create({
        ...opts,
        autoDeleteSeconds: this.autoDeleteSeconds,
      });
    } catch (err) {
      if (!(err instanceof FreestyleApiError && err.status === 400)) throw err;
      console.warn(
        `[${LOG_LABEL}] autoDeleteSeconds=${this.autoDeleteSeconds} refused (${err.message}); creating with the plan's cap`,
      );
      return this.freestyle.vms.create(opts);
    }
  }

  private configPayload(opts: EnsureOptions) {
    return buildConfigPayload({
      runtime: opts.workload?.runtime ?? "node",
      packageManager: workloadPackageManager(opts.workload),
      repo: opts.repo ?? null,
      extraRepos: opts.extraRepos ?? [],
      port: opts.workload?.devPort ?? DEFAULT_DEV_PORT,
      tenant: opts.tenant,
      cloneOnly: opts.cloneOnly === true,
      apps: opts.workload?.apps,
    });
  }

  private async waitForDaemon(url: string): Promise<void> {
    const deadline = Date.now() + this.daemonBootTimeoutMs;
    while (Date.now() < deadline) {
      if (await daemonAnswers(url)) return;
      await sleep(HEALTH_POLL_MS);
    }
    throw new Error(
      `sandbox daemon at ${url} did not answer /health within ${this.daemonBootTimeoutMs / 1000}s`,
    );
  }

  /**
   * Deletes the VM only once its shutdown sync is confirmed. Otherwise the
   * user's unpushed work may still be on its disk, so it is detached instead:
   * the handle is free for a new sandbox, and the VM stays recoverable by id
   * until Freestyle's auto-delete. Detached, it is cut off the network and
   * paused: if it wakes up, its agent or a late sync must not push to the
   * branch the new sandbox works on.
   *
   * `keep` always detaches: the daemon also exits 0 when it skips the publish,
   * as it does rebooted and not configured yet.
   */
  async delete(handle: string, { keep = false } = {}): Promise<void> {
    this.cancelRelease(handle);
    const found = await this.find(handle, { refresh: true });
    this.lookups.delete(handle);
    if (!found) return;
    const synced = await this.syncedOnShutdown(found.vm);
    if (synced && !keep) {
      await found.vm.delete();
      return;
    }
    // Outgoing traffic first: if this fails, the handle's VM is still reachable.
    const firewall = await found.vm.firewallRules();
    for (const rule of firewall.rules) {
      await this.freestyle.firewall.rules.delete(rule.id);
    }
    const { rules } = await this.freestyle.tls.rules.list({
      vmId: found.vm.id,
    });
    for (const rule of rules) await this.freestyle.tls.rules.delete(rule.id);
    await found.vm.update({ slug: "" });
    await tryPause(handle, found.vm);
    this.appIngress.delete(handle);
    console.warn(
      `[${LOG_LABEL}] ${handle}: shutdown sync ${synced ? "ran" : "not confirmed"}; detached VM ${found.vm.id} instead of deleting it`,
    );
  }

  /**
   * Stops the daemon, which publishes unsaved work to git on SIGTERM, then the
   * sidecar, which flushes its mounts. The daemon exits 0 even when that
   * publish fails, so its log decides.
   */
  private async syncedOnShutdown(vm: Vm): Promise<boolean> {
    try {
      const { state } = await vm.data();
      if (state !== "running") await within(START_TIMEOUT_MS, vm.start());
      const sync = vm.exec({
        command: [
          "since=$(date +%s)",
          `docker stop -t 30 ${CONTAINER} >/dev/null`,
          `code=$(docker inspect -f '{{.State.ExitCode}}' ${CONTAINER})`,
          `docker stop -t 10 ${SIDECAR} >/dev/null`,
          `[ "$code" = 0 ] && ! docker logs --since "$since" ${CONTAINER} 2>&1 | grep -q "shutdown publish failed"`,
        ].join("; "),
        timeoutMs: 60_000,
      });
      return (await within(SHUTDOWN_SYNC_TIMEOUT_MS, sync)).statusCode === 0;
    } catch {
      return false;
    }
  }

  async lastTermination(_handle: string): Promise<PodTermination | null> {
    return null;
  }

  /** A paused VM is alive: the next request resumes it. */
  async alive(handle: string): Promise<boolean> {
    return (await this.find(handle, { refresh: true })) !== null;
  }

  /**
   * A paused VM on an old base: reused, traffic would wake it on its old
   * daemon, so its caller should `ensure` it, which replaces it.
   */
  async stale(handle: string): Promise<boolean> {
    const found = await this.find(handle, { refresh: true });
    return found !== null && (await this.pausedOnOldBase(found));
  }

  /** `ensure` only returns once the daemon answers, so this only has to see that. */
  async *watchClaimLifecycle(
    handle: string,
    signal?: AbortSignal,
  ): AsyncGenerator<ClaimPhase, void, unknown> {
    const since = Date.now();
    yield { kind: "claiming", since };
    let announced = false;
    while (!signal?.aborted) {
      const found = await this.find(handle, { refresh: true }).catch(
        () => null,
      );
      if (found) {
        if (!announced) {
          announced = true;
          yield { kind: "warming-daemon", since: Date.now() };
        }
        if (await daemonAnswers(found.daemon.url)) {
          yield { kind: "ready" };
          return;
        }
      }
      if (Date.now() - since > WATCH_TIMEOUT_MS) {
        yield {
          kind: "failed",
          reason: found ? "crash-loop-backoff" : "claim-never-created",
          message: found
            ? "the sandbox VM exists but its daemon never answered"
            : "no sandbox VM was created",
        };
        return;
      }
      await sleep(1_000);
    }
  }

  async hasSchedulableCapacity(): Promise<boolean> {
    return true;
  }

  async getPreviewUrl(handle: string): Promise<string | null> {
    return (await this.find(handle)) ? this.daemonUrl(handle) : null;
  }

  async proxyDaemonRequest(
    handle: string,
    path: string,
    init: ProxyRequestInit,
  ): Promise<Response> {
    const found = await this.find(handle);
    if (!found) {
      return Response.json({ error: "sandbox not found" }, { status: 404 });
    }
    const reread = async () =>
      (await this.find(handle, { refresh: true }))?.daemon ?? null;
    try {
      return await this.timeDaemonRequest(RUNNER_KIND.freestyle, () =>
        proxyDaemonWithRetry(found.daemon, path, init, {
          unauthorized: async () => {
            const fresh = await reread();
            return fresh && fresh.token !== found.daemon.token ? fresh : null;
          },
          unreachable: async () => {
            await this.wake(handle);
            return reread();
          },
        }),
      );
    } catch (err) {
      // The caller's deadline (a few seconds for file reads and git status)
      // is shorter than a resume, so wake the VM in the background: the
      // client's next attempt then finds the daemon up.
      if (!init.signal?.aborted || isTimeout(init.signal.reason)) {
        void this.wake(handle).catch((wakeErr) =>
          console.warn(
            `[${LOG_LABEL}] wake ${handle} failed: ${errMsg(wakeErr)}`,
          ),
        );
      }
      throw err;
    }
  }

  /**
   * Starts a paused VM and waits for its daemon; a running one is left alone.
   * Traffic to the domain is supposed to resume a paused VM, but a request
   * that times out first leaves it paused, and nothing but `ensure` called
   * `start`. One wake per handle at a time. Claiming a rebooted daemon stays
   * with `ensure`, which has the sandbox's config.
   */
  wake(handle: string): Promise<void> {
    return this.waking.run(handle, async () => {
      const found = await this.find(handle);
      if (!found) return;
      const { state } = await found.vm.data();
      if (state === "running") return;
      await found.vm.start();
      await this.waitForDaemon(found.daemon.url);
      await markInUse(found.daemon);
      console.log(`[${LOG_LABEL}] woke ${handle} (was ${state})`);
    });
  }

  /** The daemon's public address and bearer, for a host serving `sandbox-api`. */
  async daemonEndpoint(handle: string): Promise<DaemonAddress | null> {
    return (await this.find(handle))?.daemon ?? null;
  }

  async adoptLiveClaim(_id: SandboxId, handle: string): Promise<boolean> {
    return (await this.find(handle, { refresh: true })) !== null;
  }

  async resolvePreviewUpstreamUrl(handle: string): Promise<string | null> {
    return (await this.find(handle))?.daemon.url ?? null;
  }

  proxyPreviewRequest(handle: string, request: Request): Promise<Response> {
    return proxyPreview(
      request,
      {
        base: () => this.resolvePreviewUpstreamUrl(handle).catch(() => null),
        invalidate: () => this.lookups.delete(handle),
        retryBase: () =>
          this.find(handle, { refresh: true })
            .then((f) => f?.daemon.url ?? null)
            .catch(() => null),
      },
      LOG_LABEL,
    );
  }

  async markTenantPoolsDirty(
    _repoUrl: string,
    _ref: string,
  ): Promise<string[]> {
    return [];
  }

  /**
   * Pause after `graceMs`. Pausing keeps memory and disk, so this costs the
   * sandbox nothing but a resume.
   *
   * ponytail: in-process timer, lost on restart; the idle timeout pauses the
   * VM anyway, only later.
   */
  async releaseAfter(handle: string, graceMs: number): Promise<void> {
    this.cancelRelease(handle);
    const timer = setTimeout(() => {
      this.releaseTimers.delete(handle);
      void this.pauseIfIdle(handle, graceMs).catch((err) =>
        console.warn(`[${LOG_LABEL}] pause ${handle} failed: ${errMsg(err)}`),
      );
    }, graceMs);
    timer.unref?.();
    this.releaseTimers.set(handle, timer);
  }

  /**
   * `renewTtl` cancels only this process's timer, so a turn that started
   * through another replica still has to be seen: the daemon's clock counts
   * its requests and streaming runs. A daemon that won't say is left to the
   * VM's idle timeout.
   */
  private async pauseIfIdle(handle: string, graceMs: number): Promise<void> {
    const found = await this.find(handle);
    if (!found) return;
    const idleMs = await daemonIdleMs(found.daemon.url);
    if (idleMs === null || idleMs < graceMs) return;
    await pauseVm(found.vm);
  }

  /** The VM's idle timeout already counts every request as activity. */
  async renewTtl(handle: string): Promise<void> {
    this.cancelRelease(handle);
  }

  /**
   * Pause every running VM of ours whose daemon reports `idlePauseMs` without
   * use. The daemon's clock counts requests and streaming runs, not the dev
   * server's own traffic. Returns the handles paused; never throws.
   */
  async pauseIdle(): Promise<string[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    try {
      const paused: (string | null)[] = [];
      // One page's idle checks in flight at a time; offset accounts for VMs this sweep already paused out of the "running" filter.
      for (let offset = 0; ; ) {
        const { vms } = await this.freestyle.vms.list({
          state: "running",
          limit: IDLE_SWEEP_PAGE,
          offset,
        });
        const results = await Promise.all(
          vms.map((data) => this.pauseIfOverIdle(data)),
        );
        paused.push(...results);
        if (vms.length < IDLE_SWEEP_PAGE) break;
        offset += vms.length - results.filter((h) => h !== null).length;
      }
      return paused.filter((h) => h !== null);
    } catch (err) {
      console.warn(`[${LOG_LABEL}] idle sweep failed: ${errMsg(err)}`);
      return [];
    } finally {
      this.sweeping = false;
    }
  }

  private async pauseIfOverIdle(
    data: Awaited<ReturnType<Freestyle["vms"]["list"]>>["vms"][number],
  ): Promise<string | null> {
    const handle = data.slug;
    if (!handle || !data.metadata[TOKEN_KEY]) return null;
    // A fork's daemon keeps the snapshot's clock until its first config.
    if (Date.now() - Date.parse(data.createdAt) < this.idlePauseMs) {
      return null;
    }
    const idleMs = await daemonIdleMs(this.daemonUrl(handle));
    if (idleMs === null || idleMs < this.idlePauseMs) return null;
    try {
      await pauseVm(this.freestyle.vms.ref(data.id));
    } catch (err) {
      console.warn(`[${LOG_LABEL}] pause ${handle} failed: ${errMsg(err)}`);
      return null;
    }
    this.cancelRelease(handle);
    console.log(
      `[${LOG_LABEL}] paused ${handle}, daemon idle ${Math.round(idleMs / 60_000)}m`,
    );
    return handle;
  }

  /**
   * Look at every paused VM of ours that Freestyle is about to delete. One with
   * nothing unsaved is deleted now. One whose repo holds work git's remote
   * lacks is stopped, which pushes the work, and deleted once that push is
   * confirmed. When it isn't, the VM is paused again, which resets Freestyle's
   * clock, so it stays until a returning user's next run pushes the work; past
   * `KEEP_UNSAVED_MAX_MS` it is deleted anyway. Both the check and the push
   * use a clone credential minted for the sweep, when `mintCloneUrl` gives one.
   * Returns the handles deleted; never throws.
   *
   * ponytail: a kept VM costs one start a day; a per-VM "kept" mark would
   * save that if many pile up.
   */
  async retireIdle(): Promise<string[]> {
    if (this.retiring) return [];
    this.retiring = true;
    try {
      const deleted: string[] = [];
      const seen = new Set<string>();
      for (let offset = 0; ; ) {
        const { vms } = await this.freestyle.vms.list({
          state: "paused",
          limit: IDLE_SWEEP_PAGE,
          offset,
        });
        let gone = 0;
        // One at a time: each check starts a VM.
        for (const data of vms) {
          if (data.slug) seen.add(data.slug);
          const handle = await this.retireIfDue(data);
          if (handle) {
            deleted.push(handle);
            gone++;
          }
        }
        if (vms.length < IDLE_SWEEP_PAGE) break;
        offset += vms.length - gone;
      }
      // A VM resumed since it was listed is no longer paused, nor due.
      for (const handle of this.retireCandidates.keys()) {
        if (!seen.has(handle)) this.retireCandidates.delete(handle);
      }
      return deleted;
    } catch (err) {
      console.warn(`[${LOG_LABEL}] retire sweep failed: ${errMsg(err)}`);
      return [];
    } finally {
      this.retiring = false;
    }
  }

  private async retireIfDue(
    data: Awaited<ReturnType<Freestyle["vms"]["list"]>>["vms"][number],
  ): Promise<string | null> {
    const handle = data.slug;
    if (!handle || !data.metadata[TOKEN_KEY] || !data.autoDeleteSeconds) {
      return null;
    }
    const lastUp = Math.max(
      Date.parse(data.updatedAt),
      Date.parse(data.lastNetworkActivity ?? data.updatedAt),
    );
    const deletesAt = lastUp + data.autoDeleteSeconds * 1000;
    const dueAt = deletesAt - RETIRE_MARGIN_MS;
    if (Date.now() < dueAt - RETIRE_SWEEP_MS) return null;
    const listing = this.mintCloneUrl ? retireListingOf(handle, data) : null;
    if (Date.now() < dueAt) {
      // Due at the next sweep: listed now, so the host's push covers it by then.
      if (listing) this.retireCandidates.set(handle, listing);
      return null;
    }
    const cloneUrl = listing ? await this.mintRetireCloneUrl(listing) : null;
    if (
      listing &&
      !cloneUrl &&
      !this.retireCandidates.has(handle) &&
      Date.now() < deletesAt - 2 * RETIRE_SWEEP_MS
    ) {
      // First seen already due (this host just started): give the push a sweep.
      this.retireCandidates.set(handle, listing);
      return null;
    }
    this.retireCandidates.delete(handle);
    const keepable =
      Date.now() - Date.parse(data.createdAt) <= KEEP_UNSAVED_MAX_MS;
    const vm = this.freestyle.vms.ref(data.id);
    const retire = async (why: string) => {
      await vm.delete();
      this.lookups.delete(handle);
      this.appIngress.delete(handle);
      console.log(`[${LOG_LABEL}] retired ${handle}: ${why}`);
      return handle;
    };
    try {
      await vm.start();
      // The refresh is a daemon request, so it restarts the daemon's idle clock.
      const refreshedAt =
        cloneUrl && listing
          ? await this.refreshRetireCredential(handle, data, cloneUrl)
          : null;
      const { statusCode } = await vm.exec({
        command: NOTHING_UNSAVED,
        timeoutMs: 60_000,
      });
      if (statusCode === 0) return await retire("nothing unsaved");
      // A user who came back while this ran keeps their VM running.
      // Measured before asking: the time the answer takes is not use.
      const quietFor =
        refreshedAt === null ? RETIRE_MARGIN_MS : Date.now() - refreshedAt;
      const idleMs = await daemonIdleMs(this.daemonUrl(handle));
      if (idleMs !== null && idleMs < quietFor) return null;
      // The daemon's shutdown sync pushes the work, to a rescue branch when
      // the remote branch moved on.
      if (await this.syncedOnShutdown(vm)) {
        return await retire("pushed its unsaved work on shutdown");
      }
      if (!keepable) {
        return await retire("unsaved work could not be pushed, past keeping");
      }
      await vm
        .exec({ command: `docker start ${SIDECAR} ${CONTAINER}` })
        .catch(() => {});
      await pauseVm(vm);
      console.warn(
        `[${LOG_LABEL}] kept ${handle} (VM ${data.id}): its repo has work that is not on the remote`,
      );
    } catch (err) {
      console.warn(`[${LOG_LABEL}] retire ${handle} failed: ${errMsg(err)}`);
      await vm.pause().catch(() => {});
    }
    return null;
  }

  /** Never throws: a failed mint leaves the VM's own credential in place. */
  private async mintRetireCloneUrl(
    listing: RetireListing,
  ): Promise<string | null> {
    const [identity] = listing.repos;
    if (!this.mintCloneUrl || !identity || !listing.tenant) return null;
    try {
      return await this.mintCloneUrl(ensureRepoOf(identity), {
        tenant: listing.tenant,
        bufferMs: RETIRE_CREDENTIAL_BUFFER_MS,
      });
    } catch (err) {
      console.warn(
        `[${LOG_LABEL}] clone credential mint for ${listing.handle} failed: ${errMsg(err)}`,
      );
      return null;
    }
  }

  /**
   * Hands the started VM's daemon a fresh clone URL, which it sets on
   * `origin` before answering. Returns when the daemon last heard from this
   * sweep, or null when it did not; never throws.
   */
  private async refreshRetireCredential(
    handle: string,
    data: { metadata: Record<string, string> },
    cloneUrl: string,
  ): Promise<number | null> {
    const token = data.metadata[TOKEN_KEY];
    const patch = gitCredentialRefreshPatch({
      repo: { cloneUrl, userName: "", userEmail: "" },
    });
    if (!token || !patch) return null;
    try {
      await retry(() => postConfig(this.daemonUrl(handle), token, patch), {
        maxAttempts: 8,
        minTimeout: 250,
        maxTimeout: 4_000,
        isRetriable: (err) =>
          err instanceof ConfigRequestError && err.status === 502,
      });
    } catch (err) {
      console.warn(
        `[${LOG_LABEL}] retire ${handle}: credential refresh failed: ${redact(errMsg(err), cloneUrl)}`,
      );
    }
    // After the last attempt either way: one that reached the daemon moved its clock.
    return Date.now();
  }

  /**
   * The paused VMs the retire sweep checks next, with the tenant and repo
   * whose clone credential it will mint, so a host's credential push covers
   * them. Empty without `mintCloneUrl`.
   */
  listSandboxes(): RetireListing[] {
    return [...this.retireCandidates.values()];
  }

  private cancelRelease(handle: string): void {
    const timer = this.releaseTimers.get(handle);
    if (timer) clearTimeout(timer);
    this.releaseTimers.delete(handle);
  }

  close(): void {
    if (this.idleSweep) clearInterval(this.idleSweep);
    if (this.retireSweep) clearInterval(this.retireSweep);
    for (const timer of this.releaseTimers.values()) clearTimeout(timer);
    this.releaseTimers.clear();
    this.lookups.clear();
  }
}

/** A VM the retire sweep checks next, as `SandboxListing` names it. */
interface RetireListing {
  handle: string;
  tenant: { orgId: string; userId: string } | null;
  repos: RepoIdentity[];
  orgFs: false;
}

/**
 * Freestyle caps metadata at 63 characters and matches it like Kubernetes
 * labels, so only values a label would take are written.
 */
const LABEL_VALUE = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

/**
 * VM metadata naming the repo as its credential is minted: by repository
 * record, or by connection and GitHub owner and name. Empty when the repo has
 * no such identity or a value would not fit.
 */
export function repoMetadata(
  repo: EnsureOptions["repo"],
): Record<string, string> {
  const identity = repo ? repoIdentityOf(repo) : null;
  if (!identity) return {};
  let entries: Record<string, string>;
  if ("repositoryId" in identity) {
    entries = { [REPOSITORY_KEY]: identity.repositoryId };
  } else {
    const [owner = "", name = ""] = identity.repo.split("/");
    entries = {
      [CONNECTION_KEY]: identity.connectionId,
      [REPO_OWNER_KEY]: owner,
      [REPO_NAME_KEY]: name,
    };
  }
  return Object.values(entries).every((v) => LABEL_VALUE.test(v))
    ? entries
    : {};
}

function retireListingOf(
  handle: string,
  data: { metadata: Record<string, string> },
): RetireListing | null {
  const m = data.metadata;
  const orgId = m[ORG_KEY];
  const userId = m[USER_KEY];
  if (!orgId || !userId) return null;
  const repositoryId = m[REPOSITORY_KEY];
  const connectionId = m[CONNECTION_KEY];
  const owner = m[REPO_OWNER_KEY];
  const name = m[REPO_NAME_KEY];
  let repo: RepoIdentity;
  if (repositoryId) repo = { repositoryId };
  else if (connectionId && owner && name) {
    repo = { connectionId, repo: `${owner}/${name}` };
  } else return null;
  return { handle, tenant: { orgId, userId }, repos: [repo], orgFs: false };
}

/** What a mint hook reads of a repo: its identity, and a connection's GitHub clone URL. */
function ensureRepoOf(identity: RepoIdentity): EnsureRepo {
  return "repositoryId" in identity
    ? {
        cloneUrl: "",
        repositoryId: identity.repositoryId,
        userName: "",
        userEmail: "",
      }
    : {
        cloneUrl: `https://github.com/${identity.repo}.git`,
        connectionId: identity.connectionId,
        userName: "",
        userEmail: "",
      };
}

/** Stops waiting for `call` after `ms`; the call itself may still finish. */
async function within<T>(ms: number, call: Promise<T>): Promise<T> {
  const timer = new AbortController();
  const timeout = sleep(ms, { signal: timer.signal }).then(() => {
    throw new Error(`no answer within ${ms / 1000}s`);
  });
  try {
    return await Promise.race([call, timeout]);
  } finally {
    timer.abort();
  }
}

async function tryPause(handle: string, vm: Vm): Promise<void> {
  await within(PAUSE_TIMEOUT_MS, pauseVm(vm)).catch((err) =>
    console.warn(`[${LOG_LABEL}] pause ${handle} failed: ${errMsg(err)}`),
  );
}

async function reboot(vm: Vm): Promise<void> {
  const call = vm.exec({ command: "reboot -f", timeoutMs: 10_000 });
  await within(REBOOT_TIMEOUT_MS, call).catch(() => {});
}

async function daemonAnswers(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Freestyle pauses an idle VM by itself (`idleTimeoutSeconds`), so a sweep can
 * find it already paused between listing it and pausing it. That 409 is the
 * outcome the sweep wanted.
 */
export async function pauseVm(vm: Pick<Vm, "pause">): Promise<void> {
  try {
    await vm.pause();
  } catch (err) {
    if (isAlreadyPaused(err)) return;
    throw err;
  }
}

export function isAlreadyPaused(err: unknown): boolean {
  return /current state: paused/i.test(errMsg(err));
}

function isTimeout(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "TimeoutError";
}

/**
 * Whether claiming a fork for `branch` fetches it, so a snapshot built for an
 * older default-branch head can't leave it on old code. A synthetic branch is
 * a routing key the daemon never checks out, and the default branch is
 * already checked out in the snapshot, so the daemon skips its fetch. An
 * unknown default branch counts as unsafe.
 */
export function fetchesOnClaim(
  branch: string | undefined,
  defaultBranch: string | null,
): boolean {
  if (!branch || isSyntheticBranch(branch)) return false;
  return defaultBranch !== null && branch !== defaultBranch;
}

/**
 * Which snapshot a new sandbox forks while its repo's default branch is at
 * `head` (null when the remote did not say):
 *
 * - `exact`: the snapshot built for `head`.
 * - `previous`, as is: a snapshot built for another head, when the claim's
 *   checkout fetches its branch (see `fetchesOnClaim`).
 * - `previous` with `refresh`, only with `fallback`: the provider moves the
 *   fork's default branch to the remote head before the claim. Needs a
 *   branch, synthetic or not: the snapshot's daemon was configured without
 *   one, so the claim is a branch change, whose checkout step re-reads HEAD
 *   and reinstalls when it moved.
 * - `cold`: the base, which clones and installs from nothing.
 */
export function pickRepoSnapshot(input: {
  head: string | null;
  defaultBranch: string | null;
  branch: string | undefined;
  exact: string | null;
  previous: { slug: string; head: string } | null;
  fallback: boolean;
}): { source: SnapshotSource; slug: string | null; refresh: boolean } {
  const { head, previous } = input;
  if (input.exact)
    return { source: "exact", slug: input.exact, refresh: false };
  if (previous && head && previous.head === head) {
    return { source: "exact", slug: previous.slug, refresh: false };
  }
  if (previous && fetchesOnClaim(input.branch, input.defaultBranch)) {
    return { source: "previous", slug: previous.slug, refresh: false };
  }
  if (previous && input.fallback && input.branch) {
    return { source: "previous", slug: previous.slug, refresh: true };
  }
  return { source: "cold", slug: null, refresh: false };
}

/** The 16-hex line `LOCKFILE_HASH` printed, if any. */
function lockfileHashOf(output: string): string | null {
  return /^[0-9a-f]{16}$/m.exec(output)?.[0] ?? null;
}

/** Span attributes of a create, for comparing how sandboxes start. */
function snapshotSpanAttributes(
  choice: Pick<
    RepoSnapshotChoice,
    "source" | "refresh" | "head" | "previous"
  > | null,
  extra: {
    fallbackEnabled: boolean;
    lockfileHash: string | null;
    downgradedBy: string | null;
  },
): Attributes {
  const attrs: Attributes = {
    "sandbox.snapshot.source": choice?.source ?? "none",
    "sandbox.snapshot.refresh": choice?.refresh ?? false,
    "sandbox.snapshot.fallback_enabled": extra.fallbackEnabled,
  };
  if (choice?.head) attrs["sandbox.snapshot.head"] = choice.head;
  const previous = choice?.previous;
  if (previous) {
    attrs["sandbox.snapshot.previous_head"] = previous.head;
    if (previous.lockfileHash && extra.lockfileHash) {
      attrs["sandbox.snapshot.lockfile_changed"] =
        previous.lockfileHash !== extra.lockfileHash;
    }
  }
  if (extra.downgradedBy) {
    attrs["sandbox.snapshot.downgraded_by"] = extra.downgradedBy;
  }
  return attrs;
}

/**
 * Restarts a resumed daemon's idle clock. It still holds the last use before
 * the pause, so until the caller's first request lands, any replica's idle
 * sweep reads hours of idle and pauses the VM again. Any bearer call counts as
 * use; never throws.
 */
async function markInUse({ url, token }: DaemonAddress): Promise<void> {
  // A 502 is the edge not routing the just-started VM yet, as in the org-fs relay.
  await retry(
    async () => {
      const res = await fetch(`${url}/_sandbox/tasks`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(MARK_IN_USE_TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (!res.ok) {
        throw new ConfigRequestError(res.status, "", "/_sandbox/tasks");
      }
    },
    {
      maxAttempts: 8,
      minTimeout: 250,
      maxTimeout: 4_000,
      isRetriable: (err) =>
        err instanceof ConfigRequestError && err.status === 502,
    },
  ).catch((err) =>
    console.warn(`[${LOG_LABEL}] ${url}: idle clock reset failed`, err),
  );
}

/** The daemon's `/idle` doesn't count as use; null when it won't say. */
async function daemonIdleMs(url: string): Promise<number | null> {
  try {
    const res = await fetch(`${url}/_sandbox/idle`, {
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const body: unknown = await res.json();
    return typeof body === "object" &&
      body !== null &&
      "idleMs" in body &&
      typeof body.idleMs === "number"
      ? body.idleMs
      : null;
  } catch {
    return null;
  }
}

/** `url` without userinfo, in the same shape, so the daemon sees the same repo. */
function withoutCredentials(url: string): string {
  const parsed = new URL(url);
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}

/**
 * The head of the repo's default branch, read from the smart-HTTP ref
 * advertisement the way `git ls-remote` does, so no git binary is needed. HEAD
 * is advertised first, so the read stops at the first chunk that holds it.
 */
interface RemoteHead {
  head: string;
  defaultBranch: string | null;
}

/** `remoteHead`, logging a failure and answering null. */
function lookUpHead(cloneUrl: string): Promise<RemoteHead | null> {
  return remoteHead(cloneUrl).catch((err: unknown) => {
    console.warn(
      `[${LOG_LABEL}] default-branch head of ${normalizeRepoUrl(cloneUrl) ?? "repo"}: ${errMsg(err)}`,
    );
    return null;
  });
}

async function remoteHead(cloneUrl: string): Promise<RemoteHead | null> {
  const url = new URL(cloneUrl);
  const headers: Record<string, string> = {};
  if (url.username || url.password) {
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password);
    headers.Authorization = `Basic ${btoa(`${user}:${pass}`)}`;
  }
  const res = await fetch(
    `${withoutCredentials(cloneUrl).replace(/\/$/, "")}/info/refs?service=git-upload-pack`,
    { headers, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) },
  );
  if (!res.ok || !res.body) throw new Error(`info/refs ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < 64 * 1024) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      const line = /([0-9a-f]{40}) HEAD\0([^\n]*)/.exec(text);
      if (line) {
        const symref = /symref=HEAD:refs\/heads\/(\S+)/.exec(line[2]!)?.[1];
        return { head: line[1]!, defaultBranch: symref ?? null };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return null;
}

function credentialOf(url: string): string {
  const { username, password } = new URL(url);
  return decodeURIComponent(password || username);
}

/** `message` with the clone URL's credential masked. */
function redact(message: string, cloneUrl: string): string {
  const secret = credentialOf(cloneUrl);
  return secret ? message.replaceAll(secret, "***") : message;
}

/** Freestyle answers a fork of a deleted snapshot with 400 "snapshot <slug> does not exist". */
function isMissingSnapshot(err: unknown, slug: string): boolean {
  return (
    err instanceof FreestyleApiError &&
    err.status === 400 &&
    err.message.includes(slug)
  );
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
