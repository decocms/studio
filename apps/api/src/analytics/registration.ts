/**
 * A site's Deco Analytics registration, on the control-plane. The warehouse
 * `site_id` (`config.id`, `s<id>`) only exists there, so the hosting BFF and
 * ANALYTICS_INSTALL both go through here. Callers must already have checked
 * that the org owns `site`: the control-plane answers for any slug. A site the
 * control-plane doesn't host registers by domain instead
 * (`registerExternalAnalyticsSite`).
 */

import { z } from "zod";
import { productionUrlFromDomain } from "@decocms/shared/deco-site-production-url";
import { getSettings } from "../settings";

export type AnalyticsRegistration =
  | {
      status: "registered";
      id: string;
      /** The public `dq_…` key of a keyed site; null for a host-resolved one. */
      key: string | null;
      host: string | null;
      modules: string[];
    }
  /** `host` is the site's production domain, what a registration would use. */
  | { status: "unregistered"; host: string | null }
  /** The control-plane has no such site: an `org_sites` slug claimed when a
   *  project was created, which registers by domain like an external site. */
  | { status: "unhosted" }
  /** Unreachable or not configured: never cache this as "unregistered". */
  | { status: "error" };

/** A control-plane REST call with the service token; null when not configured. */
export async function controlplane(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response | null> {
  const { controlplaneRestUrl, controlplaneServiceToken } = getSettings();
  if (!controlplaneRestUrl || !controlplaneServiceToken) return null;
  return fetch(`${controlplaneRestUrl}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${controlplaneServiceToken}`,
      Accept: "application/json",
      ...(init.body !== undefined
        ? { "Content-Type": "application/json" }
        : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

const sitePath = (site: string, sub: string) =>
  `/sites/${encodeURIComponent(site)}/${sub}`;

export async function readAnalyticsRegistration(
  site: string,
): Promise<AnalyticsRegistration> {
  try {
    const res = await controlplane(sitePath(site, "analytics/status"));
    if (!res) return { status: "error" };
    if (await isUnknownSite(res)) return { status: "unhosted" };
    if (!res.ok) {
      console.error(
        `[analytics] status resolve HTTP ${res.status} for site="${site}"`,
      );
      return { status: "error" };
    }
    const body = (await res.json().catch(() => null)) as {
      registered?: boolean;
      host?: string | null;
      key?: string | null;
      config?: { id?: string; modules?: string[] } | null;
    } | null;
    // `config.id` is only present once the site is registered.
    if (!body?.registered || !body.config?.id) {
      return { status: "unregistered", host: body?.host ?? null };
    }
    return {
      status: "registered",
      id: body.config.id,
      key: body.key ?? null,
      host: body.host ?? null,
      modules: body.config.modules ?? [],
    };
  } catch (err) {
    console.error(`[analytics] status resolve failed for site="${site}":`, err);
    return { status: "error" };
  }
}

/** The control-plane's answer for a site it has no record of, as opposed to a
 *  404 from a wrong base URL or a missing route. */
async function isUnknownSite(res: Response): Promise<boolean> {
  if (res.status !== 404) return false;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { error?: unknown; message?: unknown } | null;
  return (
    body?.error === "not_found" &&
    typeof body.message === "string" &&
    body.message.startsWith("unknown site:")
  );
}

/** The control-plane's refusal: `code` is its machine reason (`on_cdn`, `no_domains`). */
export class AnalyticsRegistrationError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/** Register `site` with the collector by key. On a site already registered by
 *  host, the control-plane mints it a key under the same id instead, unless the
 *  collector answers `/_dq/*` on its domain (`on_cdn`). */
export async function registerAnalyticsSite(
  site: string,
  body: { key: true; domains: string[]; modules: string[] },
): Promise<void> {
  const res = await controlplane(sitePath(site, "analytics/register"), {
    method: "POST",
    body,
  });
  if (!res) throw new Error("Hosting integration is not configured");
  if (!res.ok) throw await registrationError(res);
}

async function registrationError(
  res: Response,
): Promise<AnalyticsRegistrationError> {
  const payload = (await res.json().catch(() => null)) as {
    error?: unknown;
    message?: unknown;
  } | null;
  const code = typeof payload?.error === "string" ? payload.error : null;
  return new AnalyticsRegistrationError(
    typeof payload?.message === "string"
      ? payload.message
      : (code ?? `Analytics registration failed (${res.status})`),
    code,
  );
}

const ExternalConfig = z.object({
  config: z.object({
    enabled: z.boolean().optional(),
    modules: z.array(z.string()).optional(),
    domains: z.array(z.string()).optional(),
    sampling: z.number().optional(),
    quota: z.number().optional(),
  }),
});

/** The collector config of a site the control-plane doesn't host, read by
 *  the id its registration was created with, or null when it can't be read:
 *  the caller still has the id, which is all the data views need. */
export async function readExternalAnalyticsConfig(
  id: string,
): Promise<z.infer<typeof ExternalConfig>["config"] | null> {
  try {
    const res = await controlplane(
      `/analytics/external/${encodeURIComponent(id)}`,
    );
    if (!res) return null;
    if (!res.ok) {
      console.error(
        `[analytics] external config read HTTP ${res.status} for id="${id}"`,
      );
      return null;
    }
    const parsed = ExternalConfig.safeParse(await res.json().catch(() => null));
    if (!parsed.success) {
      console.error(
        `[analytics] external config read got an invalid body for id="${id}":`,
        parsed.error.issues,
      );
      return null;
    }
    return parsed.data.config;
  } catch (err) {
    console.error(
      `[analytics] external config read failed for id="${id}":`,
      err,
    );
    return null;
  }
}

/** Register a site the control-plane doesn't host, by the domains it's live
 *  on. The warehouse id derives from the first domain, so a domain registered
 *  before answers `created: false` and no key: the key is only ever returned
 *  once, to whoever created it. */
export async function registerExternalAnalyticsSite(body: {
  domains: string[];
  modules: string[];
}): Promise<{ id: string; key: string | null; created: boolean }> {
  const res = await controlplane("/analytics/external", {
    method: "POST",
    body,
  });
  if (!res) throw new Error("Hosting integration is not configured");
  if (!res.ok) throw await registrationError(res);
  const payload = (await res.json()) as {
    id?: unknown;
    key?: unknown;
    created?: unknown;
  };
  if (typeof payload.id !== "string") {
    throw new Error("Analytics registration answered without an id");
  }
  return {
    id: payload.id,
    key: typeof payload.key === "string" ? payload.key : null,
    created: payload.created === true,
  };
}

/** The hosts a keyed site collects from: its domain with and without `www.`,
 *  since a store answers on both and the collector drops any other origin. */
export function siteDomains(host: string): string[] {
  const apex = host.toLowerCase().replace(/^www\./, "");
  return [apex, `www.${apex}`];
}

/** The host of a domain someone typed (`loja.com`, `https://www.loja.com/`). */
export function typedHost(domain: string | undefined): string | null {
  const url = productionUrlFromDomain(domain);
  const host = url ? new URL(url).hostname : null;
  return host?.includes(".") ? host : null;
}
