import { describe, expect, it } from "bun:test";
import { memoryKv } from "./hosted-test-helpers";
import {
  OTEL_AUTH_SECRET,
  OTEL_ENDPOINT_VARS,
  provisionSiteTelemetry,
  SiteTelemetryError,
  withTelemetryEndpoints,
} from "./site-telemetry";
import { createSiteTokens, importSigningKey } from "./site-token";

const ENDPOINTS = Object.entries(OTEL_ENDPOINT_VARS).map(([name, value]) => ({
  name,
  value,
  scope: "runtime" as const,
}));

describe("withTelemetryEndpoints", () => {
  it("appends the endpoints to an empty env", () => {
    expect(withTelemetryEndpoints([])).toEqual({
      vars: ENDPOINTS,
      changed: true,
    });
  });

  it("keeps every other var, in order, and updates the endpoints in place", () => {
    const { vars, changed } = withTelemetryEndpoints([
      { name: "FEATURE_X", value: "on" },
      {
        name: "DECO_OTEL_LOGS_ENDPOINT",
        value: "https://collector.example/v1/logs",
      },
      { name: "API_BASE", value: "https://api.example", scope: "build" },
    ]);
    expect(changed).toBe(true);
    expect(vars).toEqual([
      { name: "FEATURE_X", value: "on" },
      {
        name: "DECO_OTEL_LOGS_ENDPOINT",
        value: "https://otel.decocms.com/v1/logs",
      },
      { name: "API_BASE", value: "https://api.example", scope: "build" },
      {
        name: "DECO_OTEL_METRICS_ENDPOINT",
        value: "https://otel.decocms.com/v1/metrics",
        scope: "runtime",
      },
      {
        name: "DECO_OTEL_TRACES_ENDPOINT",
        value: "https://otel.decocms.com/v1/traces",
        scope: "runtime",
      },
    ]);
  });

  it("leaves a build-scoped var of the same name alone", () => {
    const build = {
      name: "DECO_OTEL_LOGS_ENDPOINT",
      value: "https://build.example",
      scope: "build" as const,
    };
    const { vars } = withTelemetryEndpoints([build]);
    expect(vars[0]).toEqual(build);
    expect(
      vars.filter(
        (v) =>
          v.name === "DECO_OTEL_LOGS_ENDPOINT" &&
          (v.scope ?? "runtime") === "runtime",
      ),
    ).toEqual([
      {
        name: "DECO_OTEL_LOGS_ENDPOINT",
        value: "https://otel.decocms.com/v1/logs",
        scope: "runtime",
      },
    ]);
  });

  it("updates every duplicate runtime var instead of leaving a stale one", () => {
    const { vars } = withTelemetryEndpoints([
      { name: "DECO_OTEL_TRACES_ENDPOINT", value: "old-1" },
      { name: "DECO_OTEL_TRACES_ENDPOINT", value: "old-2", scope: "runtime" },
    ]);
    expect(
      vars
        .filter((v) => v.name === "DECO_OTEL_TRACES_ENDPOINT")
        .map((v) => v.value),
    ).toEqual([
      "https://otel.decocms.com/v1/traces",
      "https://otel.decocms.com/v1/traces",
    ]);
  });

  it("reports no change when the endpoints are already set", () => {
    const current = [{ name: "FEATURE_X", value: "on" }, ...ENDPOINTS];
    expect(withTelemetryEndpoints(current)).toEqual({
      vars: current,
      changed: false,
    });
  });
});

/**
 * The control-plane REST API, in memory, answering in the shapes its OpenAPI
 * examples document. It records each request so the test can read the order
 * and the bodies it received.
 */
function fakeControlPlane(
  options: {
    vars?: unknown;
    envStatus?: number;
    envBody?: string;
    /** The PUT /secrets `workerSync` (absent: a knative site). */
    workerSync?: { status: string } | null;
    unreachable?: string;
  } = {},
) {
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  let env: unknown = options.vars ?? [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const controlplane = async (
    path: string,
    init: { method?: string; body?: unknown } = {},
  ) => {
    const method = init.method ?? "GET";
    requests.push({ method, path, body: init.body });
    if (options.unreachable === `${method} ${path}`) {
      throw new TypeError("fetch failed");
    }
    if (path === "/sites/acme/env" && method === "GET") {
      if (options.envBody !== undefined) {
        return new Response(options.envBody, {
          status: options.envStatus ?? 200,
        });
      }
      if (options.envStatus && options.envStatus !== 200) {
        return json(
          { error: "not_found", message: "unknown site: acme" },
          options.envStatus,
        );
      }
      return json({ vars: env, codeVars: [] });
    }
    if (path === "/sites/acme/env" && method === "PUT") {
      env = (init.body as { vars: unknown }).vars;
      return json({ vars: env });
    }
    if (path === "/sites/acme/secrets" && method === "PUT") {
      const { name } = init.body as { name: string };
      const workerSync =
        options.workerSync === undefined
          ? { status: "pushed" }
          : options.workerSync;
      return json({ name, ...(workerSync ? { workerSync } : {}) });
    }
    if (path === "/sites/acme/deploy" && method === "POST") {
      return json(
        {
          site: "acme",
          deploymentId: "d-1",
          framework: "deco-tanstack",
          status: "queued",
        },
        202,
      );
    }
    return json({ error: "not_found", message: `no route ${path}` }, 404);
  };
  return { controlplane, requests, env: () => env };
}

async function setup(cp: {
  controlplane: (
    path: string,
    init?: { method?: string; body?: unknown },
  ) => Promise<Response | null>;
}) {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pkcs8 = Buffer.from(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  ).toString("base64");
  const tokens = createSiteTokens({
    kv: memoryKv(),
    signingKey: () => importSigningKey(pkcs8),
  });
  const run = () =>
    provisionSiteTelemetry({
      site: "acme",
      controlplane: cp.controlplane,
      issueToken: () => tokens.issue("org", "acme"),
    });
  return { tokens, publicKey: pair.publicKey, run };
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    if (err instanceof SiteTelemetryError) return err;
    throw err;
  }
  throw new Error("expected a SiteTelemetryError");
}

const sequence = (cp: ReturnType<typeof fakeControlPlane>) =>
  cp.requests.map((r) => `${r.method} ${r.path}`);

describe("provisionSiteTelemetry", () => {
  it("reads the env, writes the secret, merges the env, then redeploys", async () => {
    const cp = fakeControlPlane({
      vars: [{ name: "FEATURE_X", value: "on" }],
    });
    const { tokens, publicKey, run } = await setup(cp);
    const result = await run();

    expect(sequence(cp)).toEqual([
      "GET /sites/acme/env",
      "PUT /sites/acme/secrets",
      "PUT /sites/acme/env",
      "POST /sites/acme/deploy",
    ]);
    const [record] = await tokens.list("org", "acme");
    expect(result).toEqual({
      site: "acme",
      kid: record!.kid,
      completed: ["tokenIssued", "secretWritten", "envUpdated", "redeployed"],
      deploymentId: "d-1",
    });

    // The secret is "Bearer " + a token the ingest verifies for this site.
    const secret = cp.requests[1]!.body as {
      name: string;
      value: string;
      scope: string;
    };
    expect(secret.name).toBe(OTEL_AUTH_SECRET);
    expect(secret.scope).toBe("runtime");
    expect(secret.value.startsWith("Bearer ")).toBe(true);
    const [h, p, sig] = secret.value.slice("Bearer ".length).split(".");
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toMatchObject({
      site: "acme",
      kid: record!.kid,
    });
    expect(
      await crypto.subtle.verify(
        { name: "Ed25519" },
        publicKey,
        Buffer.from(sig!, "base64url"),
        new TextEncoder().encode(`${h}.${p}`),
      ),
    ).toBe(true);
    // The answer carries none of it.
    expect(JSON.stringify(result)).not.toContain(sig!);
    expect(JSON.stringify(result)).not.toContain("Bearer");

    expect(cp.env()).toEqual([
      { name: "FEATURE_X", value: "on" },
      ...ENDPOINTS,
    ]);
    expect(cp.requests[3]!.body).toEqual({ mode: "current" });
  });

  it("aborts before any write when the env read fails", async () => {
    for (const options of [
      { envStatus: 500 },
      { envBody: "<html>bad gateway</html>", envStatus: 200 },
      { envBody: JSON.stringify({ codeVars: [] }) },
      { envBody: JSON.stringify({ vars: [{ name: "X" }] }) },
      { envBody: JSON.stringify({ vars: [{ name: "X", value: 1 }] }) },
      {
        envBody: JSON.stringify({
          vars: [{ name: "X", value: "1", scope: "edge" }],
        }),
      },
      { unreachable: "GET /sites/acme/env" },
    ]) {
      const cp = fakeControlPlane(options);
      const { tokens, run } = await setup(cp);
      const err = await rejection(run());
      expect(err.completed).toEqual([]);
      expect(sequence(cp)).toEqual(["GET /sites/acme/env"]);
      expect(await tokens.list("org", "acme")).toEqual([]);
    }
  });

  it("answers 404 for a site the control-plane doesn't host", async () => {
    const cp = fakeControlPlane({ envStatus: 404 });
    const { run } = await setup(cp);
    const err = await rejection(run());
    expect([err.status, err.code]).toEqual([404, "site_not_hosted"]);
  });

  it("stops after the secret on a site that isn't a Cloudflare Worker", async () => {
    const cp = fakeControlPlane({
      vars: [{ name: "FEATURE_X", value: "on" }],
      workerSync: null,
    });
    const { run } = await setup(cp);
    const err = await rejection(run());
    expect([err.status, err.code]).toEqual([422, "unsupported_platform"]);
    expect(err.completed).toEqual(["tokenIssued", "secretWritten"]);
    expect(sequence(cp)).toEqual([
      "GET /sites/acme/env",
      "PUT /sites/acme/secrets",
    ]);
    expect(cp.env()).toEqual([{ name: "FEATURE_X", value: "on" }]);
  });

  it("leaves the env alone when the worker didn't receive the secret", async () => {
    for (const status of ["failed", "skipped-no-cf-config"]) {
      const cp = fakeControlPlane({ workerSync: { status } });
      const { run } = await setup(cp);
      const err = await rejection(run());
      expect([err.status, err.code]).toEqual([502, "secret_not_on_worker"]);
      expect(sequence(cp)).toEqual([
        "GET /sites/acme/env",
        "PUT /sites/acme/secrets",
      ]);
      expect(cp.env()).toEqual([]);
    }
  });

  it("doesn't redeploy when the env write fails", async () => {
    const cp = fakeControlPlane({ unreachable: "PUT /sites/acme/env" });
    const { run } = await setup(cp);
    const err = await rejection(run());
    expect([err.status, err.code]).toEqual([502, "controlplane_failed"]);
    expect(err.completed).toEqual(["tokenIssued", "secretWritten"]);
    expect(sequence(cp)).not.toContain("POST /sites/acme/deploy");
  });

  it("skips the env write and the redeploy when the endpoints are already set", async () => {
    const cp = fakeControlPlane({ vars: ENDPOINTS });
    const { run } = await setup(cp);
    const result = await run();
    expect(result.completed).toEqual(["tokenIssued", "secretWritten"]);
    expect(result.deploymentId).toBeNull();
    expect(sequence(cp)).toEqual([
      "GET /sites/acme/env",
      "PUT /sites/acme/secrets",
    ]);
  });

  it("fails closed when the control-plane isn't configured", async () => {
    const { tokens, run } = await setup({ controlplane: async () => null });
    const err = await rejection(run());
    expect([err.status, err.code]).toEqual([503, "hosting_unconfigured"]);
    expect(await tokens.list("org", "acme")).toEqual([]);
  });
});
