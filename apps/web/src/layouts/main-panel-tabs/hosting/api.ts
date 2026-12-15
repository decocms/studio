/**
 * The control-plane BFF's wire shapes and the few formatters the Hosting tab
 * reads them through.
 *
 * All traffic goes through `/api/:org/hosting/:site/*`, so the control-plane
 * service token never reaches the browser; the client only ever sees the
 * proxied JSON these types describe.
 */

import type { useT } from "@/i18n/use-t.ts";

export interface Deployment {
  id: string;
  env?: string | null;
  framework?: string | null;
  commitSha?: string | null;
  shortCommit?: string | null;
  phase?: string | null;
  up?: boolean | null;
  production?: boolean | null;
  servingUrl?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
  createdAt?: string | null;
  source?: "managed" | "observed" | string;
  buildMessage?: string | null;
}

/** One deploy-timeline event (deploy / redeploy / rollback). */
export interface DeploymentHistoryEvent {
  id: string;
  env?: string | null;
  commitSha?: string | null;
  deploymentId?: string | null;
  framework?: string | null;
  action?: string | null;
  /** Event kind: `build` | `fast-deploy` | `deploy`. Absent on legacy rows. */
  type?: string | null;
  /** Event outcome: `pending` | `success` | `failure`. Absent on legacy rows. */
  outcome?: string | null;
  actor?: string | null;
  createdAt?: string | null;
}

/** Build-logs payload for one commit/env. `configured:false` means the platform
 *  has no build-log wiring; otherwise `text` is inline and `url` is a presigned
 *  link (expires ~5min, never cached). */
export interface BuildLogs {
  configured?: boolean;
  available?: boolean;
  reason?: string | null;
  url?: string | null;
  text?: string | null;
  truncated?: boolean;
  logs?: { name: string; url: string; sizeBytes?: number }[];
}

export type EnvScope = "runtime" | "build";

export interface EnvVar {
  name: string;
  value: string;
  /** Build phase: "runtime" (default, injected onto the running site) or "build"
   *  (passed to the build only). Absent ⇒ runtime. */
  scope?: EnvScope;
}

/** True when two vars share identity (name + effective scope). A name may exist
 *  once per scope, so edit/delete must match on both. */
export function sameEnvVar(a: EnvVar, b: { name: string; scope: EnvScope }) {
  return a.name === b.name && (a.scope ?? "runtime") === b.scope;
}

/** Secrets are listed by NAME only; values are write-only and never returned.
 *  `origin`: "control-plane" (in the CP store) or "worker" (bound on the CF
 *  Worker out-of-band, e.g. `wrangler secret put`, shown for visibility). */
export interface Secret {
  name: string;
  origin?: "control-plane" | "worker";
  /** Build phase: "runtime" (runtime bundle / CF Worker store) or "build"
   *  (mounted by the build Job only). Absent ⇒ runtime. */
  scope?: EnvScope;
  boundOnWorker?: boolean;
  /** Control-plane runtime secret on a Cloudflare worker site, when the worker
   *  could be read: `missing` = stored but NOT on the worker yet, so the site
   *  does not see it. Absent = n/a or unknown. Says nothing about the VALUE: a
   *  changed secret the worker still holds the old value of reads `synced`. */
  workerSync?: "synced" | "missing";
  /** The current value is not confirmed on the Cloudflare worker, and the
   *  control-plane pushes it right after the next production code deploy.
   *  Independent of `workerSync` (a new secret is also `missing`, a changed
   *  one is still `synced`). Only ever `true`: an older control-plane never
   *  sends it, and anything else reads as absent ({@link isPendingDeploy}). */
  pendingDeploy?: true;
}

/**
 * What a secret save did to the site's Cloudflare worker, read off the PUT
 * answer: `{ name, workerSync?: { status, pendingDeploy? } }`. `workerSync` is
 * there for a worker site's runtime secret, status only (the control-plane keeps
 * the Cloudflare error server-side).
 *
 * - `saved`: nothing to warn about (pushed, or not a worker site).
 * - `pending-deploy`: stored, and Cloudflare refused the write only because the
 *   worker's newest version is not the deployed one. The control-plane pushes
 *   it right after the next production code deploy.
 * - `not-on-worker`: stored, the push failed, and nothing will retry it.
 */
export type SecretSaveOutcome = "saved" | "pending-deploy" | "not-on-worker";

export function secretSaveOutcome(res: unknown): SecretSaveOutcome {
  const sync = workerSyncOf(res);
  if (sync?.status !== "failed") return "saved";
  return sync.pendingDeploy === true ? "pending-deploy" : "not-on-worker";
}

/** True when a secret DELETE answer (`{ name, deleted, workerSync? }`) says the
 *  Cloudflare worker still binds the name the store just dropped. */
export function secretStillOnWorker(res: unknown): boolean {
  return workerSyncOf(res)?.status === "failed";
}

function workerSyncOf(
  res: unknown,
): { status: unknown; pendingDeploy: unknown } | null {
  if (!res || typeof res !== "object" || !("workerSync" in res)) return null;
  const sync = res.workerSync;
  if (!sync || typeof sync !== "object") return null;
  return {
    status: "status" in sync ? sync.status : undefined,
    pendingDeploy: "pendingDeploy" in sync ? sync.pendingDeploy : undefined,
  };
}

/** The runtime secrets the list reports as stored but not on the worker. */
export function secretsMissingOnWorker(secrets: Secret[]): string[] {
  return secrets.filter((s) => s.workerSync === "missing").map((s) => s.name);
}

/** True when the list says the next production code deploy applies this
 *  secret's current value. The rows arrive as unchecked JSON, so only the
 *  literal `true` counts. */
export function isPendingDeploy(secret: Secret): boolean {
  return secret.pendingDeploy === true;
}

/** The secrets the list reports as waiting for a production code deploy. */
export function secretsPendingDeploy(secrets: Secret[]): string[] {
  return secrets.filter(isPendingDeploy).map((s) => s.name);
}

/** True while the list still reports a secret the worker is behind on: out of
 *  it, or waiting for a deploy. What a re-read after a redeploy waits out. */
export function secretsAwaitingWorker(secrets: Secret[]): boolean {
  return secrets.some((s) => s.workerSync === "missing" || isPendingDeploy(s));
}

export interface Redirect {
  id?: string;
  from: string;
  to: string;
  type?: "permanent" | "temporary";
  source?: string;
}

export interface DnsRecord {
  type: string;
  name: string;
  value: string;
}

export interface Domain {
  host: string;
  canonical?: boolean;
  /** Neutral, client-facing status from the BFF (the substrate is hidden). */
  status?: "active" | "pending" | "action-required";
  /** A stable code for extra context (e.g. `zone-not-onboarded`), i18n-mapped. */
  detail?: string;
  /** The exact registrar records to create, computed by the BFF. */
  dns?: DnsRecord[];
}

export interface DomainsResult {
  dnsTemplate?: DnsRecord[];
  items?: Domain[];
}

export type Translate = ReturnType<typeof useT>;

export function list<T>(data: unknown, key: string): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object") {
    const v = (data as Record<string, unknown>)[key];
    if (Array.isArray(v)) return v as T[];
  }
  return [];
}

/** Studio never shows the substrate, only the client-facing framework. */
export function frameworkLabel(slug: string | null | undefined): string | null {
  if (slug === "deco-deno") return "Deco Deno";
  if (slug === "deco-tanstack") return "Deco TanStack";
  return slug ?? null;
}

export function statusVariant(
  s: string | null | undefined,
): "success" | "destructive" | "warning" | "secondary" {
  const v = (s ?? "").toLowerCase();
  if (v.includes("ready") || v.includes("success") || v.includes("active")) {
    return "success";
  }
  if (v.includes("fail") || v.includes("error")) return "destructive";
  if (v.includes("build") || v.includes("pend") || v.includes("progress")) {
    return "warning";
  }
  return "secondary";
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return "—";
  const secs = Math.round((Date.now() - ms) / 1000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31536000],
    ["month", 2592000],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ];
  for (const [unit, size] of units) {
    if (Math.abs(secs) >= size)
      return rtf.format(-Math.round(secs / size), unit);
  }
  return rtf.format(-secs, "second");
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(secs >= 10 ? 0 : 1)}s`;
  const total = Math.round(secs);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

/** Thrown by {@link fetchJson}/{@link mutateJson}; carries the real HTTP status
 *  so callers don't have to guess it back out of the error message. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The pre-token condition: the upstream (or its proxy) answers 401. Rendered as
 *  a calm "not connected" state, not a red error. Keyed on the actual status,
 *  not the error message — a BFF route can phrase its 401 body however it
 *  likes without silently breaking this check. */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Validate a hostname for domain attachment. Returns error message or null if valid. */
export function validateHostname(hostname: string): string | null {
  const host = hostname.trim();

  if (!host) return null;

  // Must contain at least one dot (at least 2 labels); unfiltered so an empty label fails below.
  const withoutRoot = host.endsWith(".") ? host.slice(0, -1) : host;
  const labels = withoutRoot.split(".");
  if (labels.length < 2) return "Domain must include a TLD (e.g., example.com)";

  // Total length: max 253 chars
  if (host.length > 253) return "Domain name is too long (max 253 characters)";

  // Validate each label
  for (const label of labels) {
    if (label.length > 63)
      return `Label "${label}" is too long (max 63 characters)`;
    // ponytail: regex checks format; server verifies DNS, registration status, etc.
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(label)) {
      return `Label "${label}" has invalid characters or format`;
    }
  }

  // No registrar issues an all-numeric TLD, so e.g. "1.2.3.4" can never resolve.
  const tld = labels[labels.length - 1] ?? "";
  if (/^[0-9]+$/.test(tld)) {
    return "Domain must include a valid TLD, not a number";
  }

  return null;
}

function errorFromBody(body: unknown, status: number): string {
  return body && typeof body === "object" && "error" in body
    ? String((body as { error: unknown }).error)
    : `request failed (${status})`;
}

export async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(errorFromBody(body, res.status), res.status);
  return body;
}

export async function mutateJson(
  url: string,
  method: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(errorFromBody(data, res.status), res.status);
  return data;
}
