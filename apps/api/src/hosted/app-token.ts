/**
 * App tokens: what Studio, as the identity provider, hands a first-party app
 * (`@decocms/shared/app-catalog`) so the app can decide each request
 * locally, without asking Studio again. A token names one person, one
 * organization and, per site of that organization, the app's permissions the
 * credential holds there:
 *
 *   header  {"alg":"EdDSA","typ":"at+jwt","kid":"<thumbprint>"}
 *   payload {"iss":"<Studio public URL>","aud":"deco:editor","sub":"<user id>",
 *            "org":{"id","slug"},"sites":{"<slug>":{"projectId","perms":[],
 *            "settings"?,"analyticsSiteId"?}},"sitesTruncated"?:true,
 *            "cred":"mcpOAuth|apiKey|session","azp"?,"client_id"?,
 *            "iat","nbf","exp","jti"}
 *
 * `iss` is the configured public URL (`BASE_URL`), never the request's
 * origin; production without it issues nothing (503). `azp`/`client_id`
 * name the OAuth client of an MCP OAuth token.
 *
 * It lives five minutes at most, and never past the credential it came from.
 * The permissions are the CMS gates' verdicts (`resolveCmsAccess`: org
 * fence, membership, project scope with deny entries, plan, blocked org) and
 * the credential's own grant of each permission (`ctx.access.can`: basic
 * usage, an API key's allowlist, an OAuth token's tool scopes), computed with
 * a fresh access control for the organization.
 *
 * The signing key is Better Auth's `jwt` plugin key (./app-token-key.ts), the
 * one behind `set-auth-jwt`; its public half is at `/api/auth/jwks`. A session
 * JWT has no `typ` and Studio's base URL as `aud`, so an app that checks `typ`
 * and `aud` never accepts one.
 *
 * `settings` (per site, origins only) is there for the app's one-time import
 * of the site settings it now owns; the app ignores it once it has its own.
 * Tokens Studio's proxy mints (every editor tool call) carry it only when they
 * name one site, to keep the header small.
 *
 * `analyticsSiteId` is only in the tokens of an app that asks for it
 * (`AppManifest.analyticsSiteId`). Such a token names one site, carries no
 * `settings`, and isn't issued when the id can't be proven to be the site's,
 * nor while `analyticsKeyPairsEnabled` is off, except for a site registered by
 * its domain, whose token carries that registration's id until then.
 *
 * Not issued (pending product decisions, see the PR): Studio-signed JWTs
 * (`x-studio-token`, the gateway), on-behalf-of API keys, impersonated
 * sessions, and so hosted Decopilot runs. Every other credential gets exactly
 * what it holds (its role, an API key's allowlist, an OAuth token's tool
 * scopes): there is no per-caller clamp.
 */

import { SignJWT } from "jose";
import type { AppManifest } from "@decocms/shared/app-catalog";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import { isValidSiteSlug } from "@decocms/shared/site-slug";
import {
  createSsoGate,
  credentialOrganizationFence,
  DENY,
} from "@/api/routes/me";
import {
  provenAnalyticsSiteId,
  registeredAnalyticsSiteId,
} from "@/analytics/site-id";
import type { StudioContext } from "@/core/studio-context";
import { getSettings } from "@/settings";
import type { AppSigner } from "./app-token-key";
import { type CmsAccessOptions, resolveCmsAccess } from "./cms-access";

const APP_TOKEN_TYPE = "at+jwt";
const APP_TOKEN_TTL_SECONDS = 5 * 60;
/** The most sites one token names; ask for one site past this. */
const MAX_TOKEN_SITES = 100;

/**
 * The `iss` of app tokens: the configured public URL's origin; in
 * development and tests the request's base URL when none is configured;
 * null (issue nothing) in production without one.
 */
export function appTokenIssuer(
  settings: { baseUrl?: string; nodeEnv: string },
  requestBaseUrl: string | undefined,
): string | null {
  const configured =
    settings.baseUrl ??
    (settings.nodeEnv === "production" ? undefined : requestBaseUrl);
  if (!configured) return null;
  try {
    return new URL(configured).origin;
  } catch {
    return null;
  }
}

/** Who a token is for, or why this credential may not hold one. */
export type AppTokenSubject =
  | {
      userId: string;
      credential: "mcpOAuth" | "apiKey" | "session";
      /** The one organization the credential is bound to, or null. */
      fence: string | null;
      /** Unix seconds after which the credential no longer works, or null. */
      notAfter: number | null;
      /** The OAuth client of an MCP OAuth token, or null. */
      clientId: string | null;
    }
  | { refused: { error: string; code: string } };

/**
 * Only a person acting as themselves: an MCP OAuth access token, an API key
 * bound to one organization (not on behalf of someone else), and, when
 * `allowSession` (Studio's own proxy to the app's connection), a browser
 * session that is not an admin's impersonation. A Studio JWT
 * (`x-studio-token`, a channel token, the gateway's `iss: mesh`) is minted
 * for one connection or service and never turns into an app token.
 */
export function appTokenSubject(
  ctx: StudioContext,
  options: { allowSession: boolean },
): AppTokenSubject {
  const refused = (error: string, code = "credential_not_supported") => ({
    refused: { error, code },
  });
  const userId = ctx.auth.user?.id;
  if (!userId) return refused("Unauthorized", "unauthenticated");
  if (ctx.auth.impersonatedBy) {
    return refused(
      "forbidden: an impersonated session cannot hold an app token",
    );
  }
  if (ctx.auth.onBehalfOf) {
    return refused("forbidden: an on-behalf-of key cannot hold an app token");
  }
  const fence = credentialOrganizationFence(ctx);
  if (fence === DENY) {
    return refused(
      "forbidden: credential is scoped to another organization",
      "org_fence",
    );
  }
  const expiry = ctx.auth.credentialExpiresAt?.getTime();
  const notAfter =
    expiry !== undefined && Number.isFinite(expiry)
      ? Math.floor(expiry / 1000)
      : null;
  const method = ctx.auth.method;
  if (method === "mcpOAuth" && !ctx.auth.apiKey) {
    return {
      userId,
      credential: "mcpOAuth",
      fence,
      notAfter,
      clientId: ctx.auth.oauthClientId ?? null,
    };
  }
  if (method === "apiKey" && ctx.auth.apiKey && fence !== null) {
    return { userId, credential: "apiKey", fence, notAfter, clientId: null };
  }
  if (
    options.allowSession &&
    method === "session" &&
    !ctx.auth.apiKey &&
    fence === null
  ) {
    return { userId, credential: "session", fence, notAfter, clientId: null };
  }
  return refused("forbidden: this credential cannot hold an app token");
}

export interface AppTokenSite {
  projectId: string | null;
  perms: string[];
  /** Origins only, for the app's one-time import of the site's settings. */
  settings?: {
    previewServerUrl: string | null;
    productionUrl: string | null;
    fastPreviewInPlace: boolean;
  };
  /** The site's id in Deco Analytics (../analytics/site-id.ts). */
  analyticsSiteId?: string;
}

export interface AppTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  org: { id: string; slug: string };
  sites: Record<string, AppTokenSite>;
  /** Present when the organization has more sites than a token names. */
  sitesTruncated?: true;
  cred: "mcpOAuth" | "apiKey" | "session";
  /** The OAuth client (RFC 9068 `client_id`, OIDC `azp`) of an MCP OAuth token. */
  azp?: string;
  client_id?: string;
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
}

export type AppTokenResult =
  | { token: string; claims: AppTokenClaims }
  | { status: 401 | 403 | 404 | 409 | 422 | 503; error: string; code: string };

/**
 * The token of `app` for `ctx`'s credential in the organization `org` (slug,
 * or id with `by: "id"`), naming every site the caller may at least read,
 * or only `site`. An organization the caller cannot see answers 404.
 */
export async function issueAppToken(
  ctx: StudioContext,
  app: AppManifest,
  input: {
    org: string;
    by?: "slug" | "id";
    site?: string;
    allowSession?: boolean;
    /**
     * Past `MAX_TOKEN_SITES`: keep the first sites (slug order) and say so
     * (`sitesTruncated`) instead of refusing.
     */
    truncate?: boolean;
    /**
     * `always` (default): each site carries its Studio settings.
     * `single-site`: only when the token names exactly one site.
     */
    settings?: "always" | "single-site";
    /** Better Auth's key (`betterAuthSigner`); tests pass their own. */
    signer: AppSigner;
    /** `iss`; by default `appTokenIssuer(getSettings(), ctx.baseUrl)`. */
    issuer?: string | null;
    now?: number;
    /** The plan's answer (tests pass one). */
    cmsPlan?: CmsAccessOptions["cmsPlan"];
  },
): Promise<AppTokenResult> {
  const issuer =
    input.issuer !== undefined
      ? input.issuer
      : appTokenIssuer(getSettings(), ctx.baseUrl);
  if (!issuer) {
    return {
      status: 503,
      error: "app tokens are not configured on this Studio",
      code: "app_tokens_unconfigured",
    };
  }
  const subject = appTokenSubject(ctx, {
    allowSession: input.allowSession === true,
  });
  if ("refused" in subject) {
    return {
      status: subject.refused.code === "unauthenticated" ? 401 : 403,
      ...subject.refused,
    };
  }
  const notFound = {
    status: 404 as const,
    error: "organization not found",
    code: "org_not_found",
  };
  if (input.site !== undefined && !isValidSiteSlug(input.site)) {
    return { status: 404, error: "site not found", code: "site_not_found" };
  }
  if (app.analyticsSiteId && input.site === undefined) {
    return {
      status: 422,
      error: "a token for this app names one site; send `site`",
      code: "site_required",
    };
  }
  const db = ctx.db;
  if (!db || !input.org) return notFound;
  const org = await db
    .selectFrom("organization")
    .select(["id", "slug", "metadata"])
    .where(input.by === "id" ? "id" : "slug", "=", input.org)
    .executeTakeFirst();
  if (!org || isOrgArchived(org)) return notFound;
  if (subject.fence !== null && subject.fence !== org.id) return notFound;
  const [ssoAllowed] = await createSsoGate(
    ctx,
    subject.userId,
  )([{ orgId: org.id }]);
  if (!ssoAllowed) return notFound;

  const permissionIds = app.permissions.map((p) => p.id);
  const access = (
    await resolveCmsAccess(ctx, [org.id], {
      site: input.site,
      permissions: permissionIds,
      cmsPlan: input.cmsPlan,
      // One row past the cap tells "too many" without reading them all.
      siteLimit: input.site === undefined ? MAX_TOKEN_SITES + 1 : undefined,
    })
  ).get(org.id);
  if (!access) return notFound;
  const held = new Set(access.permissions ?? []);

  const sites: Record<string, AppTokenSite> = {};
  let count = 0;
  let truncated = false;
  for (const [slug, verdict] of Object.entries(access.sites).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const perms = app.permissions
      .filter((p) => verdict.allowed[p.cms] && held.has(p.id))
      .map((p) => p.id);
    if (perms.length === 0 || !verdict.allowed.read) continue;
    if (count === MAX_TOKEN_SITES) {
      if (input.truncate) {
        console.warn(
          `[app-token] ${app.id} token for org ${org.id} names the first ${MAX_TOKEN_SITES} sites only`,
        );
        truncated = true;
        break;
      }
      return {
        status: 422,
        error: `a token names up to ${MAX_TOKEN_SITES} sites; ask for one site`,
        code: "too_many_sites",
      };
    }
    count++;
    const project = verdict.project;
    sites[slug] = {
      projectId: project?.id ?? null,
      perms,
      ...(project && input.settings !== "single-site" && !app.analyticsSiteId
        ? {
            settings: {
              previewServerUrl: project.previewServerOrigin,
              productionUrl: project.productionOrigin,
              fastPreviewInPlace: project.fastPreviewInPlace,
            },
          }
        : {}),
    };
  }
  if (input.site !== undefined && !Object.hasOwn(sites, input.site)) {
    return { status: 404, error: "site not found", code: "site_not_found" };
  }
  if (app.analyticsSiteId && input.site !== undefined) {
    let id: string | null;
    if (getSettings().analyticsKeyPairsEnabled) {
      const proven = await provenAnalyticsSiteId(ctx, org.id, input.site);
      if (!("id" in proven)) return proven;
      id = proven.id;
    } else {
      id = await registeredAnalyticsSiteId(ctx, org.id, input.site);
    }
    if (!id) {
      return {
        status: 503,
        error: "Analytics credentials are not enabled on this Studio yet",
        code: "key_pairs_disabled",
      };
    }
    sites[input.site]!.analyticsSiteId = id;
  }
  // A one-site token from the proxy still carries that site's settings (the
  // editor's one-time import).
  const only = Object.keys(sites);
  if (
    input.settings === "single-site" &&
    only.length === 1 &&
    !app.analyticsSiteId
  ) {
    const project = access.sites[only[0]!]?.project;
    if (project) {
      sites[only[0]!]!.settings = {
        previewServerUrl: project.previewServerOrigin,
        productionUrl: project.productionOrigin,
        fastPreviewInPlace: project.fastPreviewInPlace,
      };
    }
  }

  const now = Math.floor((input.now ?? Date.now()) / 1000);
  const exp = Math.min(
    now + APP_TOKEN_TTL_SECONDS,
    subject.notAfter ?? Number.POSITIVE_INFINITY,
  );
  if (exp <= now) {
    return {
      status: 401,
      error: "the credential has expired",
      code: "unauthenticated",
    };
  }
  const key = await input.signer().catch((error: unknown) => {
    console.error("[app-token] no signing key", (error as Error).message);
    return null;
  });
  if (!key) {
    return {
      status: 503,
      error: "app tokens cannot be signed right now",
      code: "app_tokens_unconfigured",
    };
  }
  const claims: AppTokenClaims = {
    iss: issuer,
    aud: app.audience,
    sub: subject.userId,
    org: { id: org.id, slug: org.slug },
    sites,
    ...(truncated ? { sitesTruncated: true as const } : {}),
    cred: subject.credential,
    ...(subject.clientId
      ? { azp: subject.clientId, client_id: subject.clientId }
      : {}),
    iat: now,
    nbf: now,
    exp,
    jti: crypto.randomUUID(),
  };
  const token = await new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "EdDSA", typ: APP_TOKEN_TYPE, kid: key.kid })
    .sign(key.privateKey);
  return { token, claims };
}
