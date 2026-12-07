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
import { FreestyleSandboxProvider, fetchesOnClaim } from "./freestyle";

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

  test("detaches a VM whose shutdown sync is not confirmed", async () => {
    const { client, log } = vmWithShutdown(1);
    const provider = new FreestyleSandboxProvider({ apiKey: "k", client });
    await provider.delete("h");
    expect(log).toEqual(["rule r1", "slug="]);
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

  function client(opts: { tokenLeft?: boolean } = {}) {
    const snapshots: string[] = [];
    const creates: Record<string, unknown>[] = [];
    const posted: string[] = [];
    const commands: string[] = [];
    const vm = {
      exec: async ({
        command,
        env,
      }: {
        command: string;
        env?: Record<string, string>;
      }) => {
        commands.push(command);
        if (env?.DAEMON_BODY) posted.push(env.DAEMON_BODY);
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
      delete: async () => {},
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
    return { fake, snapshots, creates, posted, commands };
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
    createdAt: ago(3 * DAY * 1000),
    updatedAt: ago(23 * 60 * 60_000),
    lastNetworkActivity: ago(23 * 60 * 60_000),
    ...extra,
  });

  function fleet(vms: ReturnType<typeof vm>[], unsaved: Set<string>) {
    const log: string[] = [];
    const client = {
      vms: {
        list: async () => ({ vms }),
        ref: (id: string) => ({
          start: async () => void log.push(`start ${id}`),
          pause: async () => void log.push(`pause ${id}`),
          delete: async () => void log.push(`delete ${id}`),
          exec: async () => ({ statusCode: unsaved.has(id) ? 1 : 0 }),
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
      "pause id-unsaved",
    ]);
    provider.close();
  });

  test("leaves VMs that aren't due, aren't ours, never auto-delete, or are past keeping", async () => {
    const { provider, log } = fleet(
      [
        vm("recent", { lastNetworkActivity: ago(60 * 60_000) }),
        vm("foreign", { metadata: {} }),
        vm("detached", { slug: "" }),
        vm("forever", { autoDeleteSeconds: null }),
        vm("ancient", { createdAt: ago(40 * DAY * 1000) }),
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

  test("the check reads the repo locally: unsaved means a changed file or an unpushed commit", async () => {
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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
