/**
 * Points a hosted site's telemetry at Studio's OTel ingest, which verifies the
 * site token and stamps `deco.site`, so the site's logs reach Monitor.
 *
 * Every step goes through the control-plane REST API with the service token
 * the hosting BFF uses. Callers must already have checked that the org owns
 * `site`: the control-plane answers for any slug.
 */

import { z } from "zod";
import type { SiteTokenRecord } from "./site-token";

export const OTEL_AUTH_SECRET = "DECO_OTEL_AUTH_TOKEN";

export const OTEL_ENDPOINT_VARS: Readonly<Record<string, string>> = {
  DECO_OTEL_LOGS_ENDPOINT: "https://otel.decocms.com/v1/logs",
  DECO_OTEL_METRICS_ENDPOINT: "https://otel.decocms.com/v1/metrics",
  DECO_OTEL_TRACES_ENDPOINT: "https://otel.decocms.com/v1/traces",
};

const envVarSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
  scope: z.enum(["runtime", "build"]).optional(),
});

const envSchema = z.object({ vars: z.array(envVarSchema) });

type EnvVar = z.infer<typeof envVarSchema>;

const secretPutSchema = z.object({
  workerSync: z.object({ status: z.string() }).optional(),
});

/**
 * `vars` with the three OTel endpoints set as runtime vars: an existing
 * runtime var keeps its place with the new value, a missing one is appended.
 * Every other var, including a build-scoped var of the same name, is kept.
 */
export function withTelemetryEndpoints(vars: readonly EnvVar[]): {
  vars: EnvVar[];
  changed: boolean;
} {
  let changed = false;
  const seen = new Set<string>();
  const merged = vars.map((v) => {
    if ((v.scope ?? "runtime") !== "runtime") return v;
    if (!Object.hasOwn(OTEL_ENDPOINT_VARS, v.name)) return v;
    const value = OTEL_ENDPOINT_VARS[v.name]!;
    seen.add(v.name);
    if (v.value === value) return v;
    changed = true;
    return { ...v, value };
  });
  for (const [name, value] of Object.entries(OTEL_ENDPOINT_VARS)) {
    if (seen.has(name)) continue;
    merged.push({ name, value, scope: "runtime" });
    changed = true;
  }
  return { vars: merged, changed };
}

export type TelemetryStep =
  | "tokenIssued"
  | "secretWritten"
  | "envUpdated"
  | "redeployed";

export class SiteTelemetryError extends Error {
  constructor(
    readonly code:
      | "hosting_unconfigured"
      | "site_not_hosted"
      | "env_unreadable"
      | "unsupported_platform"
      | "secret_not_on_worker"
      | "controlplane_failed",
    readonly status: 404 | 422 | 502 | 503,
    message: string,
    /** The steps that ran before the failure. */
    readonly completed: TelemetryStep[],
  ) {
    super(message);
    this.name = "SiteTelemetryError";
  }
}

/** `controlplane` from `@/analytics/registration`: null when not configured. */
type ControlPlane = (
  path: string,
  init?: { method?: string; body?: unknown },
) => Promise<Response | null>;

/**
 * Reads the env, issues a site token, writes it as the `DECO_OTEL_AUTH_TOKEN`
 * secret, merges the OTel endpoints into the env and redeploys the current
 * commit. The env is read before any write, so an unreadable env changes
 * nothing. The answer and the errors carry no secret.
 */
export async function provisionSiteTelemetry(deps: {
  site: string;
  controlplane: ControlPlane;
  issueToken: () => Promise<{ token: string; record: SiteTokenRecord }>;
}): Promise<{
  site: string;
  kid: string;
  completed: TelemetryStep[];
  deploymentId: string | null;
}> {
  const { site } = deps;
  const completed: TelemetryStep[] = [];
  const fail = (
    code: SiteTelemetryError["code"],
    status: SiteTelemetryError["status"],
    message: string,
  ) => new SiteTelemetryError(code, status, message, [...completed]);

  const call = async (
    sub: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<unknown> => {
    const label = `${init.method ?? "GET"} ${sub}`;
    let res: Response | null;
    try {
      res = await deps.controlplane(
        `/sites/${encodeURIComponent(site)}/${sub}`,
        init,
      );
    } catch (err) {
      console.error(
        `[site-telemetry] ${label} unreachable for site="${site}":`,
        err,
      );
      throw fail("controlplane_failed", 502, "Failed to reach hosting service");
    }
    if (!res) {
      throw fail(
        "hosting_unconfigured",
        503,
        "Hosting integration is not configured",
      );
    }
    const body: unknown = await res.json().catch(() => null);
    if (res.status === 404) {
      throw fail("site_not_hosted", 404, "This site isn't hosted by deco");
    }
    if (!res.ok) {
      const detail =
        body && typeof body === "object" && "message" in body
          ? `: ${String(body.message)}`
          : "";
      throw fail(
        "controlplane_failed",
        502,
        `Control-plane ${label} failed (${res.status})${detail}`,
      );
    }
    return body;
  };

  // PUT /env replaces the whole set: without a parsed read, nothing is written.
  const env = envSchema.safeParse(await call("env"));
  if (!env.success) {
    throw fail(
      "env_unreadable",
      502,
      "Couldn't read the site's environment; nothing was changed",
    );
  }

  const { token, record } = await deps.issueToken();
  completed.push("tokenIssued");

  const secret = secretPutSchema.safeParse(
    await call("secrets", {
      method: "PUT",
      body: {
        name: OTEL_AUTH_SECRET,
        value: `Bearer ${token}`,
        scope: "runtime",
      },
    }),
  );
  completed.push("secretWritten");
  // The control-plane reports `workerSync` only for a Cloudflare Worker site;
  // a knative site keeps secrets in the store, where its pods don't read them.
  const workerSync = secret.success ? secret.data.workerSync : undefined;
  if (!workerSync) {
    throw fail(
      "unsupported_platform",
      422,
      "Connecting to Monitor is only supported for sites on Cloudflare Workers",
    );
  }
  if (workerSync.status !== "pushed") {
    throw fail(
      "secret_not_on_worker",
      502,
      "The site's worker didn't receive the token; its environment was not changed",
    );
  }

  const merged = withTelemetryEndpoints(env.data.vars);
  if (!merged.changed) {
    // The endpoints are already live; the new secret is on the worker.
    return { site, kid: record.kid, completed, deploymentId: null };
  }
  await call("env", { method: "PUT", body: { vars: merged.vars } });
  completed.push("envUpdated");

  const deploy = await call("deploy", {
    method: "POST",
    body: { mode: "current" },
  });
  completed.push("redeployed");
  const deploymentId =
    deploy &&
    typeof deploy === "object" &&
    "deploymentId" in deploy &&
    typeof deploy.deploymentId === "string"
      ? deploy.deploymentId
      : null;
  return { site, kid: record.kid, completed, deploymentId };
}
