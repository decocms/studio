import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Freestyle, FreestyleApiError } from "freestyle";
import { sleep } from "@decocms/shared/std";
import {
  FreestyleSandboxProvider,
  fetchesOnClaim,
  pickRepoSnapshot,
  repoMetadata,
} from "./freestyle";
import type {
  RepoSnapshotPointer,
  RepoSnapshotRef,
  RepoSnapshotStore,
} from "./repo-snapshot-store";

const ID = { userId: "u1", projectRef: "agent:org:vmcp:feature-x" };
const realFetch = globalThis.fetch;

/** Every daemon call answers 200. */
beforeEach(() => {
  globalThis.fetch = Object.assign(async () => Response.json({}), {
    preconnect: realFetch.preconnect,
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function fakeClient(opts: { autoDeleteCap?: boolean } = {}) {
  const creates: Record<string, unknown>[] = [];
  const vm = {
    exec: async () => ({ statusCode: 0, stdout: "" }),
    delete: async () => {},
  };
  const client = {
    vms: {
      get: async () => {
        throw new FreestyleApiError(404, { code: "NOT_FOUND" });
      },
      snapshots: { get: async () => ({}) },
      create: async (options: Record<string, unknown>) => {
        creates.push(options);
        if (opts.autoDeleteCap && options.autoDeleteSeconds !== undefined) {
          throw new FreestyleApiError(400, { code: "INVALID_REQUEST" });
        }
        return { vm };
      },
    },
  };
  return { client: client as unknown as Freestyle, creates };
}

describe("FreestyleSandboxProvider", () => {
  test("creates VMs that are deleted after 4 hours paused", async () => {
    const { client, creates } = fakeClient();
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.ensure(ID);
    expect(creates.at(-1)?.autoDeleteSeconds).toBe(4 * 60 * 60);
    expect(creates.at(-1)?.maxRunSeconds).toBe(3 * 60 * 60);
    provider.close();
  });

  test("takes the plan's cap when it refuses autoDeleteSeconds", async () => {
    const { client, creates } = fakeClient({ autoDeleteCap: true });
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.ensure(ID);
    expect(creates.at(-1)).not.toHaveProperty("autoDeleteSeconds");
    provider.close();
  });

  test("retries the org-fs relay while the edge answers 502", async () => {
    const relays: number[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        if (!String(input).endsWith("/_sandbox/orgfs-config")) {
          return Response.json({});
        }
        relays.push(Date.now());
        return relays.length === 1
          ? new Response("the mapped VM refused the request", { status: 502 })
          : Response.json({ written: true });
      },
      { preconnect: realFetch.preconnect },
    );
    const { client } = fakeClient();
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.ensure(ID, { orgFsConfigJson: "{}" });
    expect(relays).toHaveLength(2);
    provider.close();
  });

  test("does not retry an org-fs relay the daemon refused", async () => {
    let relays = 0;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        if (!String(input).endsWith("/_sandbox/orgfs-config")) {
          return Response.json({});
        }
        relays++;
        return new Response("unauthorized", { status: 401 });
      },
      { preconnect: realFetch.preconnect },
    );
    const { client } = fakeClient();
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.ensure(ID, { orgFsConfigJson: "{}" });
    expect(relays).toBe(1);
    provider.close();
  });

  describe("commit signing", () => {
    const KEY = "synthetic-signing-key";
    const EMAIL = "bot@example.com";
    const baseSlug = (material: string) =>
      `studio-sandbox-${createHash("sha256").update(material).digest("hex").slice(0, 16)}`;
    const IMAGES = "example/sandbox:1\nexample/orgfs:1\nrunning";

    async function warm(commitSigning?: { email: string; privateKey: string }) {
      const execs: { command: string; env?: Record<string, string> }[] = [];
      const snapshots: string[] = [];
      const vm = {
        exec: async (call: {
          command: string;
          env?: Record<string, string>;
        }) => {
          execs.push(call);
          return { statusCode: 0, stdout: "" };
        },
        snapshot: async ({ slug }: { slug: string }) => {
          snapshots.push(slug);
        },
        delete: async () => {},
      };
      const client = {
        vms: {
          snapshots: {
            get: async () => {
              throw new FreestyleApiError(404, { code: "NOT_FOUND" });
            },
          },
          create: async () => ({ vm }),
        },
      } as unknown as Freestyle;
      const provider = new FreestyleSandboxProvider({
        apiKey: "k",
        client,
        image: "example/sandbox:1",
        orgFsSidecarImage: "example/orgfs:1",
        commitSigning,
      });
      await provider.warm();
      provider.close();
      const run = execs.find((e) =>
        e.command.startsWith("docker run -d --name sandbox"),
      );
      return { execs, run, slug: snapshots[0] };
    }

    test("hands the daemon the key without it reaching a shell line", async () => {
      const { execs, run } = await warm({ email: EMAIL, privateKey: KEY });
      expect(execs.some((e) => e.command.includes(KEY))).toBe(false);
      const install = execs.findIndex((e) => e.env?.GIT_SIGNING_KEY === KEY);
      expect(install).toBeGreaterThanOrEqual(0);
      expect(install).toBeLessThan(execs.indexOf(run!));
      expect(run!.command).toContain(
        "-v /srv/sandbox/git-signing-key:/run/git-signing/key:ro",
      );
      expect(run!.env?.GIT_SIGNING_KEY_FILE).toBe("/run/git-signing/key");
      expect(run!.env?.GIT_SIGNING_KEY_EMAIL).toBe(EMAIL);
      expect(run!.env?.GIT_SIGNING_KEY).toBeUndefined();
    });

    // Run for real: a fresh VM has no /srv/sandbox until the sidecar step, which comes later.
    test("the install command writes an owner-only key on a fresh VM", async () => {
      const { execs } = await warm({ email: EMAIL, privateKey: KEY });
      const install = execs.find((e) => e.env?.GIT_SIGNING_KEY === KEY)!;
      const root = mkdtempSync(join(tmpdir(), "freestyle-signing-"));
      try {
        const bin = join(root, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "sudo"), '#!/bin/sh\nexec "$@"\n', {
          mode: 0o755,
        });
        writeFileSync(join(bin, "chown"), "#!/bin/sh\nexit 0\n", {
          mode: 0o755,
        });
        const proc = Bun.spawnSync(
          ["sh", "-c", install.command.replaceAll("/srv/", `${root}/srv/`)],
          {
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              GIT_SIGNING_KEY: KEY,
            },
          },
        );
        expect(proc.stderr.toString()).toBe("");
        expect(proc.exitCode).toBe(0);
        const file = join(root, "srv/sandbox/git-signing-key");
        expect(readFileSync(file, "utf8")).toBe(KEY);
        expect(statSync(file).mode & 0o777).toBe(0o400);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("a rotated key builds its own base snapshot", async () => {
      const first = await warm({ email: EMAIL, privateKey: KEY });
      const rotated = await warm({ email: EMAIL, privateKey: `${KEY}-2` });
      expect(first.slug).toBe(baseSlug(`${IMAGES}\nsigning\n${EMAIL}\n${KEY}`));
      expect(rotated.slug).not.toBe(first.slug);
    });

    test("unset keeps today's snapshot and leaves the VM keyless", async () => {
      const { execs, run, slug } = await warm();
      expect(slug).toBe(baseSlug(IMAGES));
      expect(execs.some((e) => e.command.includes("git-signing"))).toBe(false);
      expect(execs.some((e) => e.env?.GIT_SIGNING_KEY)).toBe(false);
      expect(run!.env?.GIT_SIGNING_KEY_FILE).toBeUndefined();
      expect(run!.env?.GIT_SIGNING_KEY_EMAIL).toBeUndefined();
    });
  });

  test("warm caches each namespace mode in a separate base snapshot", async () => {
    const snapshots: string[] = [];
    const exec: string[] = [];
    const vm = {
      exec: async ({ command }: { command: string }) => {
        exec.push(command);
        return { statusCode: 0, stdout: "" };
      },
      snapshot: async ({ slug }: { slug: string }) => {
        snapshots.push(slug);
      },
      delete: async () => {},
    };
    const client = {
      vms: {
        snapshots: {
          get: async (slug: string) => {
            if (snapshots.includes(slug)) return {};
            throw new FreestyleApiError(404, { code: "NOT_FOUND" });
          },
        },
        create: async () => ({ vm }),
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      image: "example/sandbox:1",
    });
    await Promise.all([provider.warm(), provider.warm()]);
    await provider.warm();
    expect(snapshots).toHaveLength(1);
    expect(exec.some((c) => c.includes("example/sandbox:1"))).toBe(true);
    const ordinaryRun = exec.find((c) =>
      c.startsWith("docker run -d --name sandbox"),
    );
    expect(ordinaryRun).not.toContain("seccomp=unconfined");
    expect(ordinaryRun).not.toContain("apparmor=unconfined");
    const nested = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      image: "example/sandbox:1",
      allowUserNamespaces: true,
    });
    await nested.warm();
    expect(snapshots).toHaveLength(2);
    expect(new Set(snapshots).size).toBe(2);
    const nestedRun = exec.findLast((c) =>
      c.startsWith("docker run -d --name sandbox"),
    );
    expect(nestedRun).toContain("--security-opt seccomp=unconfined");
    expect(nestedRun).toContain("--security-opt apparmor=unconfined");
    nested.close();
    provider.close();
  });

  test("warm swallows a failed build", async () => {
    const client = {
      vms: {
        snapshots: {
          get: async () => {
            throw new FreestyleApiError(500, { code: "INTERNAL" });
          },
        },
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.warm();
    provider.close();
  });
});

describe("pauseIdle", () => {
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  const vm = (slug: string, extra: Record<string, unknown> = {}) => ({
    id: `id-${slug}`,
    slug,
    state: "running",
    metadata: { "studio-daemon-token": "t" },
    createdAt: old,
    ...extra,
  });

  test("pauses only VMs whose daemon has been unused for idlePauseMs", async () => {
    const idle: Record<string, number> = {
      quiet: 11 * 60_000,
      busy: 30_000,
      fresh: 60 * 60_000,
      foreign: 60 * 60_000,
    };
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const host = new URL(String(input)).hostname.split(".")[0]!;
        if (host === "silent") throw new Error("unreachable");
        return Response.json({ idleMs: idle[host] });
      },
      { preconnect: realFetch.preconnect },
    );
    const pauses: string[] = [];
    const client = {
      vms: {
        list: async () => ({
          vms: [
            vm("quiet"),
            vm("busy"),
            vm("silent"),
            vm("fresh", { createdAt: new Date().toISOString() }),
            vm("foreign", { metadata: {} }),
          ],
        }),
        ref: (id: string) => ({
          pause: async () => {
            pauses.push(id);
          },
        }),
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      idlePauseMs: 10 * 60_000,
    });
    expect(await provider.pauseIdle()).toEqual(["quiet"]);
    expect(pauses).toEqual(["id-quiet"]);
    provider.close();
  });

  test("doesn't skip a VM that shifts into the next page after an earlier page is paused", async () => {
    globalThis.fetch = Object.assign(
      async () => Response.json({ idleMs: 60 * 60_000 }),
      { preconnect: realFetch.preconnect },
    );
    const all = Array.from({ length: 150 }, (_, i) => vm(`v${i}`));
    const pauses: string[] = [];
    const client = {
      vms: {
        list: async ({ limit, offset }: { limit: number; offset: number }) => ({
          vms: all.slice(offset, offset + limit),
        }),
        ref: (id: string) => ({
          pause: async () => {
            pauses.push(id);
            const idx = all.findIndex((v) => v.id === id);
            all.splice(idx, 1);
          },
        }),
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      idlePauseMs: 10 * 60_000,
    });
    const result = await provider.pauseIdle();
    expect(result).toHaveLength(150);
    expect(pauses).toHaveLength(150);
    provider.close();
  });

  test("counts a VM Freestyle already paused on its own as paused", async () => {
    globalThis.fetch = Object.assign(
      async () => Response.json({ idleMs: 60 * 60_000 }),
      { preconnect: realFetch.preconnect },
    );
    const client = {
      vms: {
        list: async () => ({ vms: [vm("quiet")] }),
        ref: (id: string) => ({
          pause: async () => {
            throw new Error(
              `conflict: vm ${id} must be running to pause (current state: Paused)`,
            );
          },
        }),
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      idlePauseMs: 10 * 60_000,
    });
    expect(await provider.pauseIdle()).toEqual(["quiet"]);
    provider.close();
  });

  test("swallows a failed listing", async () => {
    const client = {
      vms: {
        list: async () => {
          throw new FreestyleApiError(500, { code: "INTERNAL" });
        },
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    expect(await provider.pauseIdle()).toEqual([]);
    provider.close();
  });
});

describe("a VM started from a long pause", () => {
  const TOKEN = "vm-token";
  /** Its daemon reports idle since the last bearer call, 2h ago before this. */
  function longPausedVm({ running = false, edge502s = 0 } = {}) {
    let lastUse = Date.now() - 2 * 60 * 60_000;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        if (pathname === "/_sandbox/idle") {
          return Response.json({ idleMs: Date.now() - lastUse });
        }
        if (pathname.startsWith("/_sandbox") && edge502s > 0) {
          edge502s--;
          return new Response("bad gateway", { status: 502 });
        }
        const auth = new Headers(init?.headers).get("authorization");
        if (pathname.startsWith("/_sandbox") && auth === `Bearer ${TOKEN}`) {
          lastUse = Date.now();
        }
        return Response.json({});
      },
      { preconnect: realFetch.preconnect },
    );
    const pauses: string[] = [];
    const client = {
      vms: {
        get: async (slug: string) => ({
          id: `id-${slug}`,
          metadata: { "studio-daemon-token": TOKEN },
        }),
        ref: (id: string) => ({
          data: async () => ({
            state: running ? "running" : "paused",
            metadata: {},
          }),
          start: async () => {
            running = true;
            return {};
          },
          pause: async () => {
            pauses.push(id);
            running = false;
          },
        }),
        list: async () => ({
          vms: running
            ? [
                {
                  id: "id-feature-x",
                  slug: "feature-x",
                  state: "running",
                  metadata: { "studio-daemon-token": TOKEN },
                  createdAt: new Date(
                    Date.now() - 24 * 60 * 60_000,
                  ).toISOString(),
                },
              ]
            : [],
        }),
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      idlePauseMs: 10 * 60_000,
    });
    return { provider, pauses };
  }

  test("is not paused by the idle sweep before ensure's caller uses it", async () => {
    const { provider, pauses } = longPausedVm();
    await provider.ensure(ID);
    expect(await provider.pauseIdle()).toEqual([]);
    expect(pauses).toEqual([]);
    provider.close();
  });

  test("is not paused by the idle sweep right after a wake", async () => {
    const { provider, pauses } = longPausedVm();
    await provider.wake("feature-x");
    expect(await provider.pauseIdle()).toEqual([]);
    expect(pauses).toEqual([]);
    provider.close();
  });

  test("still restarts the clock when the edge first answers 502", async () => {
    const { provider, pauses } = longPausedVm({ edge502s: 1 });
    await provider.ensure(ID);
    expect(await provider.pauseIdle()).toEqual([]);
    expect(pauses).toEqual([]);
    provider.close();
  });

  test("restarts the clock of one domain traffic already resumed", async () => {
    const { provider, pauses } = longPausedVm({ running: true });
    await provider.ensure(ID);
    expect(await provider.pauseIdle()).toEqual([]);
    expect(pauses).toEqual([]);
    provider.close();
  });
});

describe("releaseAfter", () => {
  test("pauses only a daemon that stayed unused through the grace", async () => {
    const idle: Record<string, number> = { quiet: 60_000, busy: 10 };
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const host = new URL(String(input)).hostname.split(".")[0]!;
        if (host === "silent") throw new Error("unreachable");
        return Response.json({ idleMs: idle[host] });
      },
      { preconnect: realFetch.preconnect },
    );
    const pauses: string[] = [];
    const client = {
      vms: {
        get: async (slug: string) => ({
          id: `id-${slug}`,
          metadata: { "studio-daemon-token": "t" },
        }),
        ref: (id: string) => ({
          pause: async () => {
            pauses.push(id);
          },
        }),
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      idlePauseMs: 0,
    });
    for (const handle of ["quiet", "busy", "silent"]) {
      await provider.releaseAfter(handle, 50);
    }
    await sleep(150);
    expect(pauses).toEqual(["id-quiet"]);
    provider.close();
  });
});

describe("resume reclaims a daemon that lost its claim", () => {
  const TOKEN = "vm-token";
  function existingVm() {
    const execs: string[] = [];
    const client = {
      vms: {
        get: async (slug: string) => ({
          id: `id-${slug}`,
          metadata: { "studio-daemon-token": TOKEN },
        }),
        ref: () => ({
          data: async () => ({
            state: "running",
            sourceSnapshotSlugAtCreate: "studio-sandbox-abc",
            metadata: {},
          }),
          exec: async ({ command }: { command: string }) => {
            execs.push(command);
            return { statusCode: 0, stdout: "" };
          },
        }),
      },
    } as unknown as Freestyle;
    return { client, execs };
  }

  /** `config` answers each /_sandbox/config call in turn; /health is up. */
  function daemon(config: ((auth: string) => Response)[]) {
    const calls: { auth: string; body: Record<string, unknown> }[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).endsWith("/_sandbox/config")) {
          return Response.json({});
        }
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        calls.push({ auth, body: JSON.parse(String(init?.body)) });
        const answer = config[calls.length - 1];
        if (!answer) throw new Error("no answer scripted");
        return answer(auth);
      },
      { preconnect: realFetch.preconnect },
    );
    return calls;
  }

  test("a daemon that still holds its token keeps it", async () => {
    const { client, execs } = existingVm();
    const calls = daemon([() => new Response("no", { status: 401 })]);
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.ensure(ID);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.auth).not.toBe(`Bearer ${TOKEN}`);
    expect(execs).toEqual([]);
    provider.close();
  });

  test("a rebooted daemon is claimed again with the VM's token", async () => {
    const { client, execs } = existingVm();
    const calls = daemon([() => Response.json({})]);
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.ensure(ID);
    expect(calls[0]!.body.auth).toEqual({ rotateToken: TOKEN });
    expect(execs).toEqual([]);
    provider.close();
  });

  test("a guest whose writes hang is rebooted, then claimed", async () => {
    const { client, execs } = existingVm();
    const calls = daemon([
      () => {
        throw new Error("The operation timed out.");
      },
      () => Response.json({}),
    ]);
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.ensure(ID);
    expect(execs).toEqual(["reboot -f"]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.auth).toEqual({ rotateToken: TOKEN });
    provider.close();
  });

  test("retries a reclaim while the edge answers 502", async () => {
    const { client, execs } = existingVm();
    const calls = daemon([
      () => new Response("the mapped VM refused the request", { status: 502 }),
      () => Response.json({}),
    ]);
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.ensure(ID);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.auth).toEqual({ rotateToken: TOKEN });
    expect(execs).toEqual([]);
    provider.close();
  });
});

describe("a resumed daemon that never answers", () => {
  test("is rebooted, then claimed", async () => {
    let rebooted = false;
    const execs: string[] = [];
    const client = {
      vms: {
        get: async (slug: string) => ({
          id: `id-${slug}`,
          metadata: { "studio-daemon-token": "vm-token" },
        }),
        ref: () => ({
          data: async () => ({
            state: "paused",
            sourceSnapshotSlugAtCreate: "studio-sandbox-abc",
            metadata: {},
          }),
          start: async () => ({}),
          exec: async ({ command }: { command: string }) => {
            execs.push(command);
            if (command === "reboot -f") rebooted = true;
            return { statusCode: 0, stdout: "" };
          },
        }),
      },
    } as unknown as Freestyle;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) =>
        String(input).endsWith("/health") && !rebooted
          ? new Response("", { status: 502 })
          : Response.json({}),
      { preconnect: realFetch.preconnect },
    );
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      daemonBootTimeoutMs: 50,
    });
    await provider.ensure(ID);
    expect(execs).toEqual(["reboot -f"]);
    provider.close();
  });
});

describe("delete", () => {
  function vmWithShutdown(statusCode: number) {
    const log: string[] = [];
    const vm = {
      id: "vm-1",
      data: async () => ({ state: "running" }),
      exec: async () => ({ statusCode, stdout: "" }),
      delete: async () => void log.push("delete"),
      update: async (o: { slug: string }) => void log.push(`slug=${o.slug}`),
      firewallRules: async () => ({ rules: [{ id: "f1" }] }),
      pause: async () => void log.push("pause"),
    };
    const client = {
      vms: {
        get: async () => ({
          id: "vm-1",
          metadata: { "studio-daemon-token": "t" },
        }),
        ref: () => vm,
      },
      tls: {
        rules: {
          list: async () => ({ rules: [{ id: "r1", domain: "h.style.dev" }] }),
          delete: async (id: string) => void log.push(`rule ${id}`),
        },
      },
      firewall: {
        rules: { delete: async (id: string) => void log.push(`cut ${id}`) },
      },
    } as unknown as Freestyle;
    return { client, log };
  }

  test("deletes a VM whose shutdown sync went through", async () => {
    const { client, log } = vmWithShutdown(0);
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.delete("h");
    expect(log).toEqual(["delete"]);
    provider.close();
  });

  test("detaches a VM whose shutdown sync is not confirmed, off the network and paused", async () => {
    const { client, log } = vmWithShutdown(1);
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.delete("h");
    expect(log).toEqual(["cut f1", "rule r1", "slug=", "pause"]);
    provider.close();
  });
});

describe("ensure with recover", () => {
  const silentSince = Date.now() - 90_000;
  /** One VM under the handle, whose daemon answers /health only if `healthy`. */
  function silentVm(opts: { createdAt: number; healthy?: boolean }) {
    const log: string[] = [];
    let held = true;
    let state = "running";
    let createdAt = opts.createdAt;
    globalThis.fetch = Object.assign(
      async () =>
        new Response("{}", {
          status: opts.healthy || createdAt !== opts.createdAt ? 200 : 502,
        }),
      { preconnect: realFetch.preconnect },
    );
    const vm = {
      data: async () => ({
        state,
        metadata: {},
        createdAt: new Date(createdAt).toISOString(),
      }),
      pause: async () => {
        log.push("pause");
        state = "paused";
      },
      start: async () => {
        log.push("start");
        state = "running";
      },
      exec: async ({ command }: { command: string }) => {
        log.push(command === "reboot -f" ? "reboot" : "sync");
        return { statusCode: 0, stdout: "" };
      },
      delete: async () => void log.push("delete"),
      firewallRules: async () => ({ rules: [{ id: "f1" }] }),
      update: async () => {
        log.push("detach");
        held = false;
      },
    };
    const client = {
      tls: { rules: { list: async () => ({ rules: [] }) } },
      firewall: { rules: { delete: async () => void log.push("cut") } },
      vms: {
        snapshots: { get: async () => ({}) },
        get: async () => {
          if (held) {
            return { id: "vm-1", metadata: { "studio-daemon-token": "t" } };
          }
          throw new FreestyleApiError(404, { code: "NOT_FOUND" });
        },
        ref: () => vm,
        create: async () => {
          log.push("create");
          held = true;
          createdAt = Date.now();
          return { vm };
        },
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      daemonBootTimeoutMs: 50,
    });
    return { provider, log };
  }

  test("a VM that does not come back from its restart is replaced at once", async () => {
    const { provider, log } = silentVm({ createdAt: silentSince - 1 });
    const sandbox = await provider.ensure(ID, {
      recover: { step: "restart", silentSince },
    });
    expect(sandbox.recovered).toBe("replaced");
    expect(log).toEqual([
      "pause",
      "start",
      "reboot",
      // Exit 0 does not prove the unsaved work was pushed, so it is kept.
      "sync",
      "cut",
      "detach",
      "pause",
      "create",
    ]);
    provider.close();
  });

  test.each(["restart", "replace"] as const)(
    "a VM another run restarted since is not cut off again: %s",
    async (step) => {
      const { provider, log } = silentVm({
        createdAt: silentSince - 1,
        healthy: true,
      });
      await provider.ensure(ID, { recover: { step: "restart", silentSince } });
      const sandbox = await provider.ensure(ID, {
        recover: { step, silentSince: silentSince + 1 },
      });
      expect(sandbox.recovered).toBe("restarted");
      expect(log).toEqual(["pause", "start"]);
      provider.close();
    },
  );

  test("only a silence soon after the restart replaces the VM", async () => {
    const { provider, log } = silentVm({
      createdAt: silentSince - 1,
      healthy: true,
    });
    const recover = async (step: "restart" | "replace", since: number) =>
      (await provider.ensure(ID, { recover: { step, silentSince: since } }))
        .recovered;
    await recover("restart", silentSince);
    // The stream lived on for two minutes, so that restart had worked.
    expect(await recover("replace", Date.now() + 120_000)).toBe("restarted");
    expect(log).toEqual(["pause", "start", "pause", "start"]);
    expect(await recover("replace", Date.now() + 1_000)).toBe("replaced");
    expect(log.slice(4)).toEqual(["sync", "cut", "detach", "pause", "create"]);
    provider.close();
  });

  test("a VM another run already put there is left alone", async () => {
    const { provider, log } = silentVm({
      createdAt: silentSince + 1,
      healthy: true,
    });
    const sandbox = await provider.ensure(ID, {
      recover: { step: "replace", silentSince },
    });
    expect(sandbox.recovered).toBe("replaced");
    expect(log).toEqual([]);
    provider.close();
  });
});

describe("a VM booted from another image's base", () => {
  /** One VM under the handle, booted from `from`; `base` says whether this image's base is built. */
  function vmFrom(opts: { from: string | null; state: string; base: boolean }) {
    const log: string[] = [];
    let held = true;
    let state = opts.state;
    const vm = {
      data: async () => ({
        state,
        sourceSnapshotSlugAtCreate: held ? opts.from : null,
        metadata: {},
      }),
      start: async () => {
        log.push("start");
        state = "running";
      },
      exec: async () => {
        log.push("sync");
        return { statusCode: 0, stdout: "" };
      },
      delete: async () => {
        log.push("delete");
        held = false;
      },
    };
    const client = {
      vms: {
        snapshots: {
          get: async () => {
            if (opts.base) return {};
            throw new FreestyleApiError(404, { code: "NOT_FOUND" });
          },
        },
        get: async () => {
          if (held) {
            return { id: "vm-1", metadata: { "studio-daemon-token": "t" } };
          }
          throw new FreestyleApiError(404, { code: "NOT_FOUND" });
        },
        ref: () => vm,
        create: async () => {
          log.push("create");
          held = true;
          return { vm };
        },
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    const base = (provider as unknown as { baseSlug(): string }).baseSlug();
    return { provider, log, base };
  }

  test("is replaced when paused, after its unsaved work is pushed", async () => {
    const { provider, log } = vmFrom({
      from: "studio-sandbox-old",
      state: "paused",
      base: true,
    });
    await provider.ensure(ID);
    expect(log).toEqual(["start", "sync", "delete", "create"]);
    provider.close();
  });

  test("is resumed while this image's base is not built yet", async () => {
    const { provider, log } = vmFrom({
      from: "studio-sandbox-old",
      state: "paused",
      base: false,
    });
    await provider.ensure(ID);
    expect(log).toEqual(["start"]);
    provider.close();
  });

  test("is left alone while it runs", async () => {
    const { provider, log } = vmFrom({
      from: "studio-sandbox-old",
      state: "running",
      base: true,
    });
    await provider.ensure(ID);
    expect(log).toEqual([]);
    provider.close();
  });

  test("a paused VM on this image's base of another size is resumed", async () => {
    const opts = { from: "", state: "paused", base: true };
    const { provider, log } = vmFrom(opts);
    opts.from = (
      provider as unknown as { baseSlug(size: string): string }
    ).baseSlug("small");
    await provider.ensure(ID);
    expect(log).toEqual(["start"]);
    provider.close();
  });

  test("is stale, not gone, while paused, so the next run ensures it", async () => {
    const paused = vmFrom({
      from: "studio-sandbox-old",
      state: "paused",
      base: true,
    });
    expect(await paused.provider.alive("h")).toBe(true);
    expect(await paused.provider.stale("h")).toBe(true);
    expect(paused.log).toEqual([]);
    paused.provider.close();
    const running = vmFrom({
      from: "studio-sandbox-old",
      state: "running",
      base: true,
    });
    expect(await running.provider.stale("h")).toBe(false);
    running.provider.close();
    const unbuilt = vmFrom({
      from: "studio-sandbox-old",
      state: "paused",
      base: false,
    });
    expect(await unbuilt.provider.stale("h")).toBe(false);
    unbuilt.provider.close();
  });

  test("a paused VM on this image's base is resumed", async () => {
    const opts = { from: "", state: "paused", base: true };
    const { provider, log, base } = vmFrom(opts);
    opts.from = base;
    await provider.ensure(ID);
    expect(log).toEqual(["start"]);
    provider.close();
  });
});

describe("repo snapshots", () => {
  const TOKEN = "ghs_secret";
  const CLONE_URL = `https://x-access-token:${TOKEN}@github.com/acme/site.git`;
  const TENANT = { orgId: "org-1", userId: "u1" };
  const REPO = {
    cloneUrl: CLONE_URL,
    branch: "thread-branch",
    userName: "u",
    userEmail: "u@example.com",
  };

  function client(opts: { tokenLeft?: boolean; refreshFails?: boolean } = {}) {
    const snapshots: string[] = [];
    const creates: Record<string, unknown>[] = [];
    const posted: string[] = [];
    const commands: string[] = [];
    const execs: { command: string; env?: Record<string, string> }[] = [];
    let deletes = 0;
    const vm = {
      exec: async ({
        command,
        env,
      }: {
        command: string;
        env?: Record<string, string>;
      }) => {
        commands.push(command);
        execs.push({ command, env });
        if (env?.DAEMON_BODY) posted.push(env.DAEMON_BODY);
        if (command.includes("rev-parse HEAD &&")) {
          return { statusCode: 0, stdout: `${head}\n${BUILT_LOCK}\n` };
        }
        if (env?.GIT_URL) {
          return opts.refreshFails
            ? {
                statusCode: 128,
                stderr: `fatal: unable to access '${CLONE_URL}'`,
              }
            : { statusCode: 0, stdout: `${REFRESHED_LOCK}\n` };
        }
        if (command.includes("/health")) {
          return { statusCode: 0, stdout: '{"ready":true}' };
        }
        if (command.includes("grep -rqsF")) {
          return {
            statusCode: 0,
            stdout: opts.tokenLeft ? "scan=0" : "scan=1",
          };
        }
        return { statusCode: 0, stdout: "" };
      },
      snapshot: async ({ slug }: { slug: string }) => {
        snapshots.push(slug);
      },
      delete: async () => {
        deletes++;
      },
    };
    const fake = {
      vms: {
        get: async () => {
          throw new FreestyleApiError(404, { code: "NOT_FOUND" });
        },
        snapshots: {
          get: async (slug: string) => {
            if (
              slug.startsWith("studio-sandbox-") ||
              snapshots.includes(slug)
            ) {
              return {};
            }
            throw new FreestyleApiError(404, { code: "NOT_FOUND" });
          },
        },
        create: async (options: Record<string, unknown>) => {
          creates.push(options);
          return { vm };
        },
      },
    } as unknown as Freestyle;
    return {
      fake,
      snapshots,
      creates,
      posted,
      commands,
      execs,
      deletes: () => deletes,
    };
  }

  const BUILT_LOCK = "0123456789abcdef";
  const REFRESHED_LOCK = "fedcba9876543210";

  /** The store every replica of one Studio shares, in memory. */
  function sharedStore() {
    const rows = new Map<string, RepoSnapshotPointer>();
    const forgotten: string[] = [];
    const keyOf = (r: RepoSnapshotRef) =>
      `${r.orgId} ${r.repoUrl}${r.installCommand ? ` install:${r.installCommand}` : ""}`;
    const store: RepoSnapshotStore = {
      get: async (r) => rows.get(keyOf(r)) ?? null,
      put: async (r, pointer) => {
        rows.set(keyOf(r), pointer);
      },
      forget: async (r, slug) => {
        forgotten.push(slug);
        if (rows.get(keyOf(r))?.slug === slug) rows.delete(keyOf(r));
      },
    };
    return { store, rows, forgotten };
  }

  const ref = (name: string) => ({
    ...ID,
    projectRef: `agent:org:vmcp:${name}`,
  });

  /** The default branch's head, as the remote advertises it. */
  let head = "a".repeat(40);
  /** The remote stops answering info/refs. */
  let refsFails = false;
  const refsRequests: { url: string; auth: string | null }[] = [];
  beforeEach(() => {
    head = "a".repeat(40);
    refsFails = false;
    refsRequests.length = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (!url.includes("/info/refs")) return Response.json({});
        refsRequests.push({
          url,
          auth: new Headers(init?.headers).get("authorization"),
        });
        return new Response(
          refsFails
            ? "nope"
            : `001e# service=git-upload-pack\n0000015${head} HEAD\0multi_ack symref=HEAD:refs/heads/main\n`,
          refsFails ? { status: 503 } : undefined,
        );
      },
      { preconnect: realFetch.preconnect },
    );
  });

  async function settled(check: () => boolean) {
    for (let i = 0; i < 100 && !check(); i++) await sleep(5);
  }

  test("the first sandbox for a repo builds its snapshot; the next forks it", async () => {
    const { fake, snapshots, creates, posted, commands } = client();
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client: fake,
    });

    const first = await provider.ensure(ref("a"), {
      tenant: TENANT,
      repo: REPO,
      repoSnapshot: true,
    });
    expect(first.warmPoolAdopted).toBe(false);
    await settled(() => snapshots.length > 0);
    expect(snapshots).toHaveLength(1);
    // Built from the default branch with the credential, snapshotted without it.
    const built = posted.filter((b) => !b.includes("thread-branch"));
    expect(built.at(0)).toContain(TOKEN);
    expect(built.at(-1)).not.toContain(TOKEN);
    // A fork's branch checkout refuses the tree install left dirty.
    expect(commands.some((c) => c.includes("reset -q --hard HEAD"))).toBe(true);

    const second = await provider.ensure(ref("b"), {
      tenant: TENANT,
      repo: REPO,
      repoSnapshot: true,
    });
    expect(creates.at(-1)?.snapshotId).toBe(snapshots[0]);
    expect(second.warmPoolAdopted).toBe(true);

    // Another org never forks it.
    await provider.ensure(ref("c"), {
      tenant: { ...TENANT, orgId: "org-2" },
      repo: REPO,
      repoSnapshot: true,
    });
    expect(String(creates.at(-1)?.snapshotId)).toStartWith("studio-sandbox-");
    provider.close();
  });

  test("an install override gets its own snapshot of the same repo", async () => {
    const { fake, snapshots, creates, posted } = client();
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client: fake,
    });
    const workload = {
      runtime: "node" as const,
      packageManager: "yarn" as const,
    };
    const filtered = {
      ...workload,
      installCommand: "bun install --filter web",
    };

    await provider.ensure(ref("a"), {
      tenant: TENANT,
      repo: REPO,
      repoSnapshot: true,
      workload,
    });
    await settled(() => snapshots.length > 0);
    expect(snapshots).toHaveLength(1);

    // Built with the default install, so the override does not fork it.
    await provider.ensure(ref("b"), {
      tenant: TENANT,
      repo: REPO,
      repoSnapshot: true,
      workload: filtered,
    });
    expect(String(creates.at(-1)?.snapshotId)).toStartWith("studio-sandbox-");
    await settled(() => snapshots.length > 1);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).not.toBe(snapshots[0]);
    // The override's snapshot was built running the override.
    expect(posted.some((b) => b.includes("bun install --filter web"))).toBe(
      true,
    );

    await provider.ensure(ref("c"), {
      tenant: TENANT,
      repo: REPO,
      repoSnapshot: true,
      workload: filtered,
    });
    expect(creates.at(-1)?.snapshotId).toBe(snapshots[1]);
    provider.close();
  });

  test("a small VM boots its own grown base and forks only small repo snapshots", async () => {
    const { fake, snapshots, creates, commands } = client();
    // Bases are built here too, so the Freestyle base each size boots shows.
    (fake.vms.snapshots as { get: (slug: string) => Promise<unknown> }).get =
      async (slug) => {
        if (snapshots.includes(slug)) return {};
        throw new FreestyleApiError(404, { code: "NOT_FOUND" });
      };
    const resizes: { at: number; storage?: number }[] = [];
    const create = fake.vms.create.bind(fake.vms);
    (fake.vms as { create: unknown }).create = async (
      o: Parameters<typeof create>[0],
    ) => {
      const r = await create(o);
      Object.assign(r.vm, {
        resize: async (opts: { storage?: number }) => {
          resizes.push({ at: commands.length, ...opts });
        },
      });
      return r;
    };
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client: fake,
    });
    const built = (prefix: string) =>
      snapshots.filter((s) => s.startsWith(prefix));
    const opts = { tenant: TENANT, repo: REPO, repoSnapshot: true };

    await provider.ensure(ref("a"), opts);
    await settled(() => built("studio-repo-").length > 0);
    await provider.ensure(ref("b"), { ...opts, vmSize: "small" });
    await settled(() => built("studio-repo-").length > 1);

    const [base, small] = built("studio-sandbox-");
    expect(small).toBeDefined();
    expect(small).not.toBe(base);
    // Only base builds boot a Freestyle base; the default size names none.
    expect(
      creates
        .map((c) => c.snapshotId)
        .filter((id) => !String(id).startsWith("studio-")),
    ).toEqual([undefined, "freestyle/ubuntu-sm"]);
    // Its disk is grown to 32 GB, filesystem included, before anything lands on it.
    expect(resizes).toHaveLength(1);
    expect(resizes[0]?.storage).toBe(32_768);
    const grow = commands[resizes[0]!.at];
    expect(grow).toContain("resize2fs");
    expect(
      commands
        .slice(resizes[0]!.at + 1)
        .some((c) => c.startsWith("docker pull")),
    ).toBe(true);
    const [repoBase, repoSmall] = built("studio-repo-");
    expect(repoSmall).not.toBe(repoBase);

    await provider.ensure(ref("c"), { ...opts, vmSize: "small" });
    expect(creates.at(-1)?.snapshotId).toBe(repoSmall);
    await provider.ensure(ref("d"), opts);
    expect(creates.at(-1)?.snapshotId).toBe(repoBase);
    // `medium` is the default by name: same base, same repo snapshot.
    await provider.ensure(ref("e"), { ...opts, vmSize: "medium" });
    expect(creates.at(-1)?.snapshotId).toBe(repoBase);
    expect(built("studio-sandbox-")).toHaveLength(2);
    provider.close();
  });

  test("a push to the default branch rebuilds; meanwhile sandboxes fork the previous head's", async () => {
    const { fake, snapshots, creates } = client();
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client: fake,
    });
    const opts = { tenant: TENANT, repo: REPO, repoSnapshot: true };
    // Builds create VMs too; a sandbox's is the one with a slug.
    const forked = () => creates.filter((c) => c.slug).at(-1)?.snapshotId;
    await provider.ensure(ref("a"), opts);
    await settled(() => snapshots.length === 1);
    const [first] = snapshots;

    await provider.ensure(ref("b"), opts);
    expect(forked()).toBe(first);
    expect(snapshots).toHaveLength(1);

    head = "b".repeat(40);
    await provider.ensure(ref("c"), opts);
    expect(forked()).toBe(first);
    await settled(() => snapshots.length === 2);
    expect(snapshots[1]).not.toBe(first);

    await provider.ensure(ref("d"), opts);
    expect(forked()).toBe(snapshots[1]);
    // The credential rides in the header, never in the URL.
    expect(refsRequests.every((r) => !r.url.includes(TOKEN))).toBe(true);
    expect(atob(refsRequests[0]!.auth!.slice("Basic ".length))).toContain(
      TOKEN,
    );
    provider.close();
  });

  test("only a fork that fetches on claim forks a snapshot behind the head", async () => {
    const { fake, snapshots, creates } = client();
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client: fake,
    });
    const forked = () => creates.filter((c) => c.slug).at(-1)?.snapshotId;
    const real = { tenant: TENANT, repo: REPO, repoSnapshot: true };
    await provider.ensure(ref("a"), real);
    await settled(() => snapshots.length === 1);
    const [first] = snapshots;

    // Current head: any branch forks it.
    await provider.ensure(ref("b"), {
      ...real,
      repo: { ...REPO, branch: "thread:abc" },
    });
    expect(forked()).toBe(first);

    // The head moves; the remote stops answering, so it can't be checked.
    head = "b".repeat(40);
    refsFails = true;
    for (const branch of ["thread:abc", "ephemeral", undefined, "main"]) {
      await provider.ensure(ref(`unknown-${branch}`), {
        ...real,
        repo: { ...REPO, branch },
      });
      expect(String(forked())).toStartWith("studio-sandbox-");
    }
    // Default branch unknown too, so even a feature branch clones fresh.
    await provider.ensure(ref("unknown-feature"), real);
    expect(String(forked())).toStartWith("studio-sandbox-");

    // The remote answers again: a branch that fetches forks the stale one
    // while the new head builds; the rest never fork the stale one.
    refsFails = false;
    await provider.ensure(ref("feature"), real);
    expect(forked()).toBe(first);
    for (const branch of ["thread:abc", "ephemeral", undefined, "main"]) {
      await provider.ensure(ref(`fresh-${branch}`), {
        ...real,
        repo: { ...REPO, branch },
      });
      expect(forked()).not.toBe(first);
    }
    await settled(() => snapshots.length === 2);
    await provider.ensure(ref("after"), {
      ...real,
      repo: { ...REPO, branch: "main" },
    });
    expect(forked()).toBe(snapshots[1]);
    provider.close();
  });

  test("a repo snapshot Freestyle deleted is forgotten, and the sandbox forks the base", async () => {
    const { fake, snapshots, creates } = client();
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client: fake,
    });
    const opts = { tenant: TENANT, repo: REPO, repoSnapshot: true };
    const forked = () => creates.filter((c) => c.slug).at(-1)?.snapshotId;
    await provider.ensure(ref("a"), opts);
    await settled(() => snapshots.length === 1);
    const [gone] = snapshots;
    await provider.ensure(ref("b"), opts);
    expect(forked()).toBe(gone);

    snapshots.length = 0;
    const create = fake.vms.create.bind(fake.vms);
    fake.vms.create = (async (options: Record<string, unknown>) => {
      if (options.snapshotId === gone && !snapshots.includes(gone)) {
        creates.push(options);
        throw new FreestyleApiError(400, {
          code: "BAD_REQUEST",
          message: `snapshot ${gone} does not exist`,
        });
      }
      return create(options);
    }) as typeof fake.vms.create;

    const sb = await provider.ensure(ref("c"), opts);
    expect(String(forked())).toStartWith("studio-sandbox-");
    expect(sb.warmPoolAdopted).toBe(false);
    // It is rebuilt right away, and the next sandbox forks the new one.
    await settled(() => snapshots.length === 1);
    await provider.ensure(ref("d"), opts);
    expect(forked()).toBe(snapshots[0]);
    provider.close();
  });

  test("builds nothing unless asked, nor for a run with no dev server", async () => {
    const { fake, snapshots } = client();
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client: fake,
    });
    await provider.ensure(ref("a"), { tenant: TENANT, repo: REPO });
    await provider.ensure(ref("b"), {
      tenant: TENANT,
      repo: REPO,
      repoSnapshot: true,
      cloneOnly: true,
    });
    await sleep(50);
    expect(snapshots).toHaveLength(0);
    provider.close();
  });

  test("a credential left on disk is never snapshotted, nor retried at once", async () => {
    const { fake, snapshots, creates } = client({ tokenLeft: true });
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client: fake,
    });
    const opts = { tenant: TENANT, repo: REPO, repoSnapshot: true };
    await provider.ensure(ref("a"), opts);
    await sleep(50);
    const builds = creates.filter((c) => !c.slug).length;
    await provider.ensure(ref("b"), opts);
    await sleep(50);
    expect(snapshots).toHaveLength(0);
    expect(creates.filter((c) => !c.slug).length).toBe(builds);
    provider.close();
  });

  describe("the last built snapshot, shared across replicas", () => {
    const fallback = {
      tenant: TENANT,
      repo: { ...REPO, branch: "main" },
      repoSnapshot: true,
      repoSnapshotFallback: true,
    };

    /** Replica A builds the snapshot of the current head and records it. */
    async function builtByAnotherReplica() {
      const shared = sharedStore();
      const a = client();
      const replicaA = new FreestyleSandboxProvider({
        apiKey: "k",
        client: a.fake,
        repoSnapshotStore: shared.store,
      });
      await replicaA.ensure(ref("a"), fallback);
      await settled(() => shared.rows.size === 1);
      replicaA.close();
      return { ...shared, built: a.snapshots[0]! };
    }

    test("a build records its snapshot, head and lockfile hash", async () => {
      const { rows, built } = await builtByAnotherReplica();
      expect([...rows.entries()]).toEqual([
        [
          "org-1 https://github.com/acme/site",
          {
            baseSnapshot: expect.stringMatching(/^studio-sandbox-/),
            slug: built,
            head: "a".repeat(40),
            lockfileHash: BUILT_LOCK,
          },
        ],
      ]);
    });

    test("an install override keeps its own last snapshot", async () => {
      const { store, rows, built } = await builtByAnotherReplica();
      const filtered = {
        ...fallback,
        workload: {
          runtime: "node" as const,
          installCommand: "bun install --filter web",
        },
      };
      head = "b".repeat(40);
      const b = client();
      const replicaB = new FreestyleSandboxProvider({
        apiKey: "k",
        client: b.fake,
        repoSnapshotStore: store,
      });
      // The default install's last snapshot is not the override's.
      await replicaB.ensure(ref("b"), filtered);
      const forked = b.creates.find((c) => c.slug)?.snapshotId;
      expect(forked).not.toBe(built);
      expect(String(forked)).toStartWith("studio-sandbox-");
      await settled(() => rows.size === 2);
      expect(
        rows.get(
          "org-1 https://github.com/acme/site install:bun install --filter web",
        )?.slug,
      ).toBe(b.snapshots[0]);
      expect(rows.get("org-1 https://github.com/acme/site")?.slug).toBe(built);
      replicaB.close();
    });

    test("while the new head builds, the default branch forks the last snapshot and moves it to the head", async () => {
      const { store, built } = await builtByAnotherReplica();
      head = "b".repeat(40);
      const b = client();
      const replicaB = new FreestyleSandboxProvider({
        apiKey: "k",
        client: b.fake,
        repoSnapshotStore: store,
      });
      // Moved before the claim, so the claim's checkout step sees the new HEAD.
      let movedBeforeClaim: boolean | undefined;
      const remote = globalThis.fetch;
      globalThis.fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          if (String(input).endsWith("/_sandbox/config")) {
            movedBeforeClaim ??= b.execs.some((e) => e.env?.GIT_URL);
          }
          return remote(input, init);
        },
        { preconnect: realFetch.preconnect },
      );
      const sb = await replicaB.ensure(ref("b"), fallback);
      expect(b.creates.find((c) => c.slug)?.snapshotId).toBe(built);
      expect(sb.warmPoolAdopted).toBe(true);
      expect(movedBeforeClaim).toBe(true);
      const refresh = b.execs.find((e) => e.env?.GIT_URL);
      expect(refresh?.env?.GIT_URL).toBe(CLONE_URL);
      expect(refresh?.command).not.toContain(TOKEN);
      // The new head still builds.
      await settled(() => b.snapshots.length === 1);
      expect(b.snapshots[0]).not.toBe(built);
      replicaB.close();
    });

    // Run for real against a local remote: only `docker exec` is stubbed.
    test("the move fetches the head into the snapshot's shallow checkout and hashes its lockfile", async () => {
      const { store } = await builtByAnotherReplica();
      head = "b".repeat(40);
      const b = client();
      const replicaB = new FreestyleSandboxProvider({
        apiKey: "k",
        client: b.fake,
        repoSnapshotStore: store,
      });
      await replicaB.ensure(ref("b"), fallback);
      replicaB.close();
      const command = b.execs.find((e) => e.env?.GIT_URL)!.command;

      const root = mkdtempSync(join(tmpdir(), "freestyle-refresh-"));
      const git = (cwd: string, ...args: string[]) => {
        const proc = Bun.spawnSync(["git", ...args], {
          cwd,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "t",
            GIT_AUTHOR_EMAIL: "t@example.com",
            GIT_COMMITTER_NAME: "t",
            GIT_COMMITTER_EMAIL: "t@example.com",
          },
        });
        if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
        return proc.stdout.toString().trim();
      };
      try {
        const remote = join(root, "remote.git");
        const work = join(root, "work");
        const repo = join(root, "app/repo");
        mkdirSync(work);
        git(root, "init", "-q", "--bare", "-b", "main", remote);
        git(work, "init", "-q", "-b", "main");
        writeFileSync(join(work, "bun.lock"), "v1\n");
        git(work, "add", ".");
        git(work, "commit", "-qm", "one");
        git(work, "push", "-q", `file://${remote}`, "main");
        git(root, "clone", "-q", "--depth", "1", `file://${remote}`, repo);
        writeFileSync(join(work, "bun.lock"), "v2\n");
        mkdirSync(join(work, "apps/web"), { recursive: true });
        writeFileSync(join(work, "apps/web/pnpm-lock.yaml"), "nested\n");
        git(work, "add", ".");
        git(work, "commit", "-qm", "two");
        git(work, "push", "-q", `file://${remote}`, "main");
        const newHead = git(work, "rev-parse", "HEAD");
        // The dev server rewrote a tracked file in the snapshot.
        writeFileSync(join(repo, "bun.lock"), "dirty\n");

        const bin = join(root, "bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "docker"),
          '#!/bin/sh\nwhile [ "$1" != sh ]; do shift; done\nexec "$@"\n',
          { mode: 0o755 },
        );
        const proc = Bun.spawnSync(
          ["sh", "-c", command.replaceAll("/app/repo", repo)],
          {
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              HOME: root,
              GIT_URL: `file://${remote}`,
            },
          },
        );
        expect(proc.stderr.toString()).toBe("");
        expect(proc.exitCode).toBe(0);
        expect(git(repo, "rev-parse", "HEAD")).toBe(newHead);
        expect(git(repo, "rev-parse", "refs/remotes/origin/main")).toBe(
          newHead,
        );
        expect(git(repo, "status", "--porcelain")).toBe("");
        expect(() => statSync(join(repo, ".git/FETCH_HEAD"))).toThrow();
        expect(proc.stdout.toString().trim()).toBe(
          // In path order, nested lockfiles included.
          createHash("sha256")
            .update("nested\nv2\n")
            .digest("hex")
            .slice(0, 16),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("a branch whose checkout fetches forks it without the provider moving it", async () => {
      const { store, built } = await builtByAnotherReplica();
      head = "b".repeat(40);
      const b = client();
      const replicaB = new FreestyleSandboxProvider({
        apiKey: "k",
        client: b.fake,
        repoSnapshotStore: store,
      });
      await replicaB.ensure(ref("b"), { ...fallback, repo: REPO });
      expect(b.creates.find((c) => c.slug)?.snapshotId).toBe(built);
      expect(b.execs.some((e) => e.env?.GIT_URL)).toBe(false);
      replicaB.close();
    });

    test("without the flag, a replica that never saw the snapshot clones fresh", async () => {
      const { store } = await builtByAnotherReplica();
      head = "b".repeat(40);
      for (const repo of [{ ...REPO, branch: "main" }, REPO]) {
        const b = client();
        const replicaB = new FreestyleSandboxProvider({
          apiKey: "k",
          client: b.fake,
          repoSnapshotStore: store,
        });
        await replicaB.ensure(ref(`b-${repo.branch}`), {
          tenant: TENANT,
          repo,
          repoSnapshot: true,
        });
        expect(String(b.creates.find((c) => c.slug)?.snapshotId)).toStartWith(
          "studio-sandbox-",
        );
        replicaB.close();
      }
    });

    test("a fork that cannot reach the head is deleted for a cold clone", async () => {
      const { store } = await builtByAnotherReplica();
      head = "b".repeat(40);
      const b = client({ refreshFails: true });
      const replicaB = new FreestyleSandboxProvider({
        apiKey: "k",
        client: b.fake,
        repoSnapshotStore: store,
      });
      const sb = await replicaB.ensure(ref("b"), fallback);
      const forks = b.creates.filter((c) => c.slug);
      expect(forks).toHaveLength(2);
      expect(String(forks[1]?.snapshotId)).toStartWith("studio-sandbox-");
      expect(b.deletes()).toBeGreaterThanOrEqual(1);
      expect(sb.warmPoolAdopted).toBe(false);
      replicaB.close();
    });

    test("a pointer from another image is ignored", async () => {
      const { store, rows } = await builtByAnotherReplica();
      const [key, pointer] = [...rows.entries()][0]!;
      rows.set(key, { ...pointer, baseSnapshot: "studio-sandbox-older" });
      head = "b".repeat(40);
      const b = client();
      const replicaB = new FreestyleSandboxProvider({
        apiKey: "k",
        client: b.fake,
        repoSnapshotStore: store,
      });
      await replicaB.ensure(ref("b"), fallback);
      expect(String(b.creates.find((c) => c.slug)?.snapshotId)).toStartWith(
        "studio-sandbox-",
      );
      replicaB.close();
    });

    test("a snapshot Freestyle deleted leaves the store too", async () => {
      const { store, rows, forgotten, built } = await builtByAnotherReplica();
      head = "b".repeat(40);
      const b = client();
      const create = b.fake.vms.create.bind(b.fake.vms);
      b.fake.vms.create = (async (options: Record<string, unknown>) => {
        if (options.snapshotId === built) {
          b.creates.push(options);
          throw new FreestyleApiError(400, {
            code: "BAD_REQUEST",
            message: `snapshot ${built} does not exist`,
          });
        }
        return create(options);
      }) as typeof b.fake.vms.create;
      const replicaB = new FreestyleSandboxProvider({
        apiKey: "k",
        client: b.fake,
        repoSnapshotStore: store,
      });
      const sb = await replicaB.ensure(ref("b"), fallback);
      expect(forgotten).toEqual([built]);
      expect(
        String(b.creates.filter((c) => c.slug).at(-1)?.snapshotId),
      ).toStartWith("studio-sandbox-");
      expect(sb.warmPoolAdopted).toBe(false);
      // The new head's build replaces the pointer once it finishes.
      await settled(() => rows.size === 1);
      expect([...rows.values()][0]?.slug).not.toBe(built);
      replicaB.close();
    });
  });
});

describe("pickRepoSnapshot", () => {
  const OLD = { slug: "studio-repo-old", head: "a".repeat(40) };
  const HEAD = "b".repeat(40);
  const pick = (input: Partial<Parameters<typeof pickRepoSnapshot>[0]>) =>
    pickRepoSnapshot({
      head: HEAD,
      defaultBranch: "main",
      branch: "main",
      exact: null,
      previous: OLD,
      fallback: false,
      ...input,
    });

  test("the head's own snapshot wins", () => {
    expect(pick({ exact: "studio-repo-new", fallback: true })).toEqual({
      source: "exact",
      slug: "studio-repo-new",
      refresh: false,
    });
    expect(pick({ previous: { ...OLD, head: HEAD } })).toEqual({
      source: "exact",
      slug: OLD.slug,
      refresh: false,
    });
  });

  test("a branch whose checkout fetches takes the previous one as is", () => {
    for (const fallback of [false, true]) {
      expect(pick({ branch: "feature-x", fallback })).toEqual({
        source: "previous",
        slug: OLD.slug,
        refresh: false,
      });
    }
  });

  test("with the fallback, any other branch takes it and moves it to the head", () => {
    for (const branch of ["main", "thread:abc", "ephemeral"]) {
      expect(pick({ branch, fallback: true })).toEqual({
        source: "previous",
        slug: OLD.slug,
        refresh: true,
      });
    }
    // The remote did not answer: the move fetches whatever it holds.
    expect(pick({ head: null, defaultBranch: null, fallback: true })).toEqual({
      source: "previous",
      slug: OLD.slug,
      refresh: true,
    });
  });

  test("clones fresh without the fallback, without a branch, or with nothing built", () => {
    const cold = { source: "cold", slug: null, refresh: false };
    expect(pick({ branch: "main" })).toEqual(cold);
    expect(pick({ branch: "thread:abc" })).toEqual(cold);
    expect(pick({ branch: undefined, fallback: true })).toEqual(cold);
    expect(pick({ branch: "", fallback: true })).toEqual(cold);
    expect(pick({ previous: null, fallback: true })).toEqual(cold);
    expect(pick({ previous: null, branch: "feature-x" })).toEqual(cold);
  });
});

describe("retireIdle", () => {
  const DAY = 24 * 60 * 60;
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const vm = (slug: string, extra: Record<string, unknown> = {}) => ({
    id: `id-${slug}`,
    slug,
    state: "paused",
    metadata: { "studio-daemon-token": "t" },
    autoDeleteSeconds: DAY,
    createdAt: ago(2 * DAY * 1000),
    updatedAt: ago(23 * 60 * 60_000),
    lastNetworkActivity: ago(23 * 60 * 60_000),
    ...extra,
  });

  function fleet(
    vms: ReturnType<typeof vm>[],
    unsaved: Set<string>,
    synced = new Set<string>(),
  ) {
    const log: string[] = [];
    const client = {
      vms: {
        list: async () => ({ vms }),
        ref: (id: string) => ({
          data: async () => ({ state: "running" }),
          start: async () => void log.push(`start ${id}`),
          pause: async () => void log.push(`pause ${id}`),
          delete: async () => void log.push(`delete ${id}`),
          exec: async ({ command }: { command: string }) => {
            if (command.includes("docker stop")) {
              log.push(`sync ${id}`);
              return { statusCode: synced.has(id) ? 0 : 1 };
            }
            if (command.startsWith("docker start")) {
              log.push(`restart ${id}`);
              return { statusCode: 0 };
            }
            return { statusCode: unsaved.has(id) ? 1 : 0 };
          },
        }),
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      idlePauseMs: 0,
      retireSweep: false,
    });
    return { provider, log };
  }

  test("deletes a VM about to be auto-deleted only when nothing on it is unsaved", async () => {
    globalThis.fetch = Object.assign(
      async () => Response.json({ idleMs: DAY * 1000 }),
      { preconnect: realFetch.preconnect },
    );
    const { provider, log } = fleet(
      [vm("clean"), vm("unsaved")],
      new Set(["id-unsaved"]),
    );
    expect(await provider.retireIdle()).toEqual(["clean"]);
    expect(log).toEqual([
      "start id-clean",
      "delete id-clean",
      "start id-unsaved",
      "sync id-unsaved",
      "restart id-unsaved",
      "pause id-unsaved",
    ]);
    provider.close();
  });

  test("deletes a VM with unsaved work once its shutdown sync pushed it", async () => {
    globalThis.fetch = Object.assign(
      async () => Response.json({ idleMs: DAY * 1000 }),
      { preconnect: realFetch.preconnect },
    );
    const { provider, log } = fleet(
      [vm("pushed")],
      new Set(["id-pushed"]),
      new Set(["id-pushed"]),
    );
    expect(await provider.retireIdle()).toEqual(["pushed"]);
    expect(log).toEqual([
      "start id-pushed",
      "sync id-pushed",
      "delete id-pushed",
    ]);
    provider.close();
  });

  test("keeps unsaved work for 3 days at most", async () => {
    globalThis.fetch = Object.assign(
      async () => Response.json({ idleMs: DAY * 1000 }),
      { preconnect: realFetch.preconnect },
    );
    const { provider, log } = fleet(
      [
        vm("young", { createdAt: ago(3 * DAY * 1000 - 60_000) }),
        vm("old", { createdAt: ago(3 * DAY * 1000 + 60_000) }),
      ],
      new Set(["id-young", "id-old"]),
    );
    expect(await provider.retireIdle()).toEqual(["old"]);
    expect(log).toEqual([
      "start id-young",
      "sync id-young",
      "restart id-young",
      "pause id-young",
      "start id-old",
      "sync id-old",
      "delete id-old",
    ]);
    provider.close();
  });

  test("leaves VMs that aren't due, aren't ours, or never auto-delete", async () => {
    const { provider, log } = fleet(
      [
        vm("recent", { lastNetworkActivity: ago(60 * 60_000) }),
        vm("foreign", { metadata: {} }),
        vm("detached", { slug: "" }),
        vm("forever", { autoDeleteSeconds: null }),
      ],
      new Set(),
    );
    expect(await provider.retireIdle()).toEqual([]);
    expect(log).toEqual([]);
    provider.close();
  });

  test("keeps running a VM whose user came back mid-check", async () => {
    globalThis.fetch = Object.assign(async () => Response.json({ idleMs: 0 }), {
      preconnect: realFetch.preconnect,
    });
    const { provider, log } = fleet([vm("back")], new Set(["id-back"]));
    expect(await provider.retireIdle()).toEqual([]);
    expect(log).toEqual(["start id-back"]);
    provider.close();
  });

  test("unsaved means a changed file or a commit the remote lacks", async () => {
    let command = "";
    const client = {
      vms: {
        list: async () => ({ vms: [vm("v")] }),
        ref: () => ({
          start: async () => {},
          delete: async () => {},
          exec: async (o: { command: string }) => {
            command = o.command;
            return { statusCode: 0 };
          },
        }),
      },
    } as unknown as Freestyle;
    const provider = new FreestyleSandboxProvider({
      apiKey: "k",
      client,
      retireSweep: false,
    });
    await provider.retireIdle();
    provider.close();
    expect(command.startsWith("docker exec sandbox ")).toBe(true);

    const root = mkdtempSync(join(tmpdir(), "retire-check-"));
    const git = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    const check = (repo: string) =>
      Bun.spawnSync([
        "sh",
        "-c",
        command
          .slice("docker exec sandbox ".length)
          .replaceAll("/app/repo", repo),
      ]).exitCode;
    try {
      const remote = join(root, "remote.git");
      const repo = join(root, "repo");
      git(root, "init", "-q", "--bare", remote);
      git(root, "clone", "-q", remote, repo);
      git(repo, "config", "user.email", "t@example.com");
      git(repo, "config", "user.name", "t");
      writeFileSync(join(repo, "a.txt"), "a\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "a");
      git(repo, "push", "-q", "origin", "HEAD:feature");
      git(repo, "fetch", "-q", "origin");
      expect(check(repo)).toBe(0);
      expect(check(join(root, "never-cloned"))).toBe(0);
      const repoless = join(root, "repoless");
      mkdirSync(join(repoless, ".deco"), { recursive: true });
      writeFileSync(join(repoless, "org"), "org\n");
      expect(check(repoless)).toBe(0);

      writeFileSync(join(repo, "b.txt"), "b\n");
      expect(check(repo)).not.toBe(0);

      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "b");
      expect(check(repo)).not.toBe(0);

      git(repo, "push", "-q", "origin", "HEAD:feature");
      git(repo, "fetch", "-q", "origin");
      expect(check(repo)).toBe(0);

      // A `--depth 1` clone tracks only its branch, so a branch pushed later
      // has no remote-tracking ref: the remote's own heads say it is pushed.
      const shallow = join(root, "shallow");
      git(root, "clone", "-q", "--depth", "1", `file://${remote}`, shallow);
      git(shallow, "config", "user.email", "t@example.com");
      git(shallow, "config", "user.name", "t");
      git(shallow, "checkout", "-q", "-b", "later");
      git(shallow, "commit", "-q", "--allow-empty", "-m", "c");
      expect(check(shallow)).not.toBe(0);
      git(shallow, "push", "-q", "-u", "origin", "later");
      expect(check(shallow)).toBe(0);

      // An unreachable remote leaves the decision to the local refs.
      git(repo, "remote", "set-url", "origin", join(root, "gone.git"));
      expect(check(repo)).toBe(0);
      git(repo, "commit", "-q", "--allow-empty", "-m", "d");
      expect(check(repo)).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("with a fresh clone credential", () => {
    const FRESH = "https://x-access-token:fresh@github.com/acme/site.git";
    const owned = (slug: string, extra: Record<string, unknown> = {}) =>
      vm(slug, {
        metadata: {
          "studio-daemon-token": "t",
          "studio-org-id": "org1",
          "studio-user-id": "user1",
          "studio-repository-id": "repo_1",
        },
        ...extra,
      });

    /** Every step in order: VM calls, the daemon's config writes, the check. */
    function credentialFleet(
      vms: ReturnType<typeof vm>[],
      opts: {
        mint: (repo: unknown, o: unknown) => Promise<string | null>;
        configStatus?: number;
        idleMs?: number;
      },
    ) {
      const log: string[] = [];
      const configs: unknown[] = [];
      // Like the daemon, any request but /idle restarts its idle clock.
      let lastRequestAt = Date.now() - DAY * 1000;
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith("/idle")) {
            const idleMs = opts.idleMs ?? Date.now() - lastRequestAt;
            // The answer takes time to arrive; that must not read as use.
            await sleep(5);
            return Response.json({ idleMs });
          }
          lastRequestAt = Date.now();
          log.push(`config ${url.hostname.split(".")[0]}`);
          configs.push(JSON.parse(String(init?.body)));
          return Response.json({}, { status: opts.configStatus ?? 200 });
        },
        { preconnect: realFetch.preconnect },
      );
      const client = {
        vms: {
          list: async () => ({ vms }),
          ref: (id: string) => ({
            data: async () => ({ state: "running" }),
            start: async () => void log.push(`start ${id}`),
            pause: async () => void log.push(`pause ${id}`),
            delete: async () => void log.push(`delete ${id}`),
            exec: async ({ command }: { command: string }) => {
              if (command.includes("docker stop")) {
                log.push(`sync ${id}`);
                return { statusCode: 0 };
              }
              if (command.startsWith("docker start")) return { statusCode: 0 };
              log.push(`check ${id}`);
              await sleep(5);
              return { statusCode: 1 };
            },
          }),
        },
      } as unknown as Freestyle;
      const provider = new FreestyleSandboxProvider({
        apiKey: "k",
        client,
        idlePauseMs: 0,
        retireSweep: false,
        mintCloneUrl: opts.mint,
      });
      return { provider, log, configs };
    }

    test("hands the daemon the fresh credential before the check and the stop", async () => {
      const mints: unknown[] = [];
      const { provider, log, configs } = credentialFleet([owned("v")], {
        mint: async (repo, o) => {
          mints.push({ repo, o });
          return FRESH;
        },
      });
      expect(await provider.retireIdle()).toEqual(["v"]);
      expect(log).toEqual([
        "start id-v",
        "config v",
        "check id-v",
        "sync id-v",
        "delete id-v",
      ]);
      expect(configs).toEqual([{ git: { repository: { cloneUrl: FRESH } } }]);
      expect(mints).toEqual([
        {
          repo: expect.objectContaining({ repositoryId: "repo_1" }),
          o: {
            tenant: { orgId: "org1", userId: "user1" },
            bufferMs: 5 * 60_000,
          },
        },
      ]);
      provider.close();
    });

    test("a failed refresh leaves the sweep as it was", async () => {
      for (const failure of [
        { mint: async () => FRESH, configStatus: 500 },
        {
          mint: async () => {
            throw new Error("mint down");
          },
        },
      ]) {
        const { provider, log } = credentialFleet([owned("v")], failure);
        expect(await provider.retireIdle()).toEqual(["v"]);
        expect(log.filter((l) => !l.startsWith("config"))).toEqual([
          "start id-v",
          "check id-v",
          "sync id-v",
          "delete id-v",
        ]);
        provider.close();
      }
    });

    test("a user who came back after the refresh keeps the VM running", async () => {
      const { provider, log } = credentialFleet([owned("v")], {
        mint: async () => FRESH,
        idleMs: 0,
      });
      expect(await provider.retireIdle()).toEqual([]);
      expect(log).toEqual(["start id-v", "config v", "check id-v"]);
      provider.close();
    });

    test("lists a VM a sweep before it is due, for the host's credential push", async () => {
      const { provider, log } = credentialFleet(
        [
          owned("soon", { lastNetworkActivity: ago(21.75 * 60 * 60_000) }),
          owned("later", { lastNetworkActivity: ago(20 * 60 * 60_000) }),
          vm("unowned", { lastNetworkActivity: ago(21.75 * 60 * 60_000) }),
        ],
        { mint: async () => FRESH },
      );
      expect(await provider.retireIdle()).toEqual([]);
      expect(log).toEqual([]);
      expect(provider.listSandboxes()).toEqual([
        {
          handle: "soon",
          tenant: { orgId: "org1", userId: "user1" },
          repos: [{ repositoryId: "repo_1" }],
          orgFs: false,
        },
      ]);
      provider.close();
    });

    test("waits one sweep for a credential when first seen already due, then goes on without", async () => {
      const vms = [
        owned("v", { lastNetworkActivity: ago(22.5 * 60 * 60_000) }),
      ];
      const { provider, log } = credentialFleet(vms, {
        mint: async () => null,
      });
      expect(await provider.retireIdle()).toEqual([]);
      expect(log).toEqual([]);
      expect(provider.listSandboxes().map((l) => l.handle)).toEqual(["v"]);
      expect(await provider.retireIdle()).toEqual(["v"]);
      expect(log).toEqual([
        "start id-v",
        "check id-v",
        "sync id-v",
        "delete id-v",
      ]);
      expect(provider.listSandboxes()).toEqual([]);
      provider.close();
    });

    test("forgets a listed VM that is no longer paused", async () => {
      const vms = [
        owned("v", { lastNetworkActivity: ago(21.75 * 60 * 60_000) }),
      ];
      const { provider } = credentialFleet(vms, { mint: async () => FRESH });
      await provider.retireIdle();
      expect(provider.listSandboxes()).toHaveLength(1);
      vms.length = 0;
      await provider.retireIdle();
      expect(provider.listSandboxes()).toEqual([]);
      provider.close();
    });
  });
});

describe("repoMetadata", () => {
  const repo = (extra: Record<string, string>) => ({
    cloneUrl: "https://x-access-token:t@github.com/Acme/Site.git",
    userName: "",
    userEmail: "",
    ...extra,
  });

  test("names a repository record, or a connection and its GitHub repo", () => {
    expect(repoMetadata(repo({ repositoryId: "repo_1" }))).toEqual({
      "studio-repository-id": "repo_1",
    });
    expect(repoMetadata(repo({ connectionId: "conn_1" }))).toEqual({
      "studio-connection-id": "conn_1",
      "studio-repo-owner": "acme",
      "studio-repo-name": "site",
    });
  });

  test("writes nothing it could not mint for or Freestyle might refuse", () => {
    expect(repoMetadata(undefined)).toEqual({});
    expect(repoMetadata(repo({}))).toEqual({});
    expect(
      repoMetadata({
        ...repo({ connectionId: "conn_1" }),
        cloneUrl: "https://gitlab.com/acme/site.git",
      }),
    ).toEqual({});
    expect(repoMetadata(repo({ repositoryId: "repo_1-" }))).toEqual({});
    expect(repoMetadata(repo({ repositoryId: "r".repeat(64) }))).toEqual({});
  });
});

describe("proxyDaemonRequest wakes a paused VM", () => {
  function pausedVm() {
    const state = { started: 0, running: false };
    const client = {
      vms: {
        get: async (slug: string) => ({
          id: `id-${slug}`,
          metadata: { "studio-daemon-token": "vm-token" },
        }),
        ref: () => ({
          data: async () => ({ state: state.running ? "running" : "paused" }),
          start: async () => {
            state.started++;
            state.running = true;
            return {};
          },
        }),
      },
    } as unknown as Freestyle;
    globalThis.fetch = Object.assign(
      async () => {
        if (!state.running) throw new Error("The operation timed out.");
        return Response.json({ ok: true });
      },
      { preconnect: realFetch.preconnect },
    );
    return { client, state };
  }

  test("an idempotent request starts the VM and is retried", async () => {
    const { client, state } = pausedVm();
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    const resp = await provider.proxyDaemonRequest("feature-x", "/git/status", {
      method: "GET",
      headers: new Headers(),
      body: null,
    });
    expect(resp.status).toBe(200);
    expect(state.started).toBe(1);
    provider.close();
  });

  test("a request that fails without a retry still wakes the VM for the next one", async () => {
    const { client, state } = pausedVm();
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await expect(
      provider.proxyDaemonRequest("feature-x", "/read", {
        method: "POST",
        headers: new Headers({ "content-type": "application/json" }),
        body: "{}",
      }),
    ).rejects.toThrow();
    await sleep(50);
    expect(state.started).toBe(1);
    provider.close();
  });

  test("a running VM is not started again", async () => {
    const { client, state } = pausedVm();
    state.running = true;
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    const resp = await provider.proxyDaemonRequest("feature-x", "/git/status", {
      method: "GET",
      headers: new Headers(),
      body: null,
    });
    expect(resp.status).toBe(200);
    expect(state.started).toBe(0);
    provider.close();
  });

  test("concurrent requests to a paused VM start it once", async () => {
    const { client, state } = pausedVm();
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    const get = () =>
      provider.proxyDaemonRequest("feature-x", "/git/status", {
        method: "GET",
        headers: new Headers(),
        body: null,
      });
    const [a, b] = await Promise.all([get(), get()]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(state.started).toBe(1);
    provider.close();
  });

  test("a caller that went away doesn't wake the VM", async () => {
    const { client, state } = pausedVm();
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    const aborted = new AbortController();
    aborted.abort();
    await provider
      .proxyDaemonRequest("feature-x", "/read", {
        method: "POST",
        headers: new Headers(),
        body: "{}",
        signal: aborted.signal,
      })
      .catch(() => {});
    await sleep(50);
    expect(state.started).toBe(0);
    provider.close();
  });

  test("a request whose deadline fired still wakes the VM", async () => {
    const { client, state } = pausedVm();
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    const signal = AbortSignal.timeout(1);
    await sleep(5);
    await provider
      .proxyDaemonRequest("feature-x", "/read", {
        method: "POST",
        headers: new Headers(),
        body: "{}",
        signal,
      })
      .catch(() => {});
    await sleep(50);
    expect(state.started).toBe(1);
    provider.close();
  });

  test("wake leaves a running VM alone", async () => {
    const { client, state } = pausedVm();
    state.running = true;
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.wake("feature-x");
    expect(state.started).toBe(0);
    provider.close();
  });
});

describe("fetchesOnClaim", () => {
  test("only a real branch other than the default one fetches", () => {
    expect(fetchesOnClaim("sandbox/thread-abc", "main")).toBe(true);
    expect(fetchesOnClaim("feature-x", "main")).toBe(true);
    expect(fetchesOnClaim("main", "main")).toBe(false);
    expect(fetchesOnClaim("feature-x", null)).toBe(false);
    expect(fetchesOnClaim("thread:abc", "main")).toBe(false);
    expect(fetchesOnClaim("ephemeral", "main")).toBe(false);
    expect(fetchesOnClaim(undefined, "main")).toBe(false);
    expect(fetchesOnClaim("", "main")).toBe(false);
  });
});
