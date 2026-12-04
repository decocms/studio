/**
 * Pending invitations carry invitees' emails. Better Auth's organization plugin
 * serves them to any member; the MCP surface that exposes them (ORGANIZATION_GET)
 * needs org:manage, and inviting needs members:manage. These guards hold the raw
 * `/api/auth/organization/*` routes to the same capabilities.
 */
import type { Context, Next } from "hono";
import { auth } from "@/auth";
import { ContextFactory } from "@/core/context-factory";
import {
  memberRole,
  scopedToAnotherOrganization,
} from "../middleware/resolve-org-from-path";

const INVITATION_READ_TOOLS = ["ORGANIZATION_MEMBER_LIST", "ORGANIZATION_GET"];

async function canReadInvitations(c: Context, orgId: string): Promise<boolean> {
  try {
    const ctx = await ContextFactory.create(c.req.raw);
    const userId = ctx.auth.user?.id;
    if (!userId || scopedToAnotherOrganization(ctx, orgId)) return false;
    const role = await memberRole(c, ctx.db, userId, orgId);
    if (!role) return false;
    ctx.access.setOrganizationId(orgId);
    ctx.access.setRole(role);
    await ctx.access.check(...INVITATION_READ_TOOLS);
    return true;
  } catch {
    return false;
  }
}

/** `GET /api/auth/organization/list-invitations`: 403 unless the caller may read invitations. */
export async function fenceListInvitations(c: Context, next: Next) {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  // The endpoint's own resolution; without a session or org it answers 401/400 itself.
  const orgId =
    c.req.query("organizationId") || session?.session.activeOrganizationId;
  if (session && orgId && !(await canReadInvitations(c, orgId))) {
    return c.json({ error: "Forbidden" }, 403);
  }
  return next();
}

/**
 * `GET /api/auth/organization/get-full-organization`: every member's app shell
 * reads it, so it stays open and only drops `invitations` for other callers.
 */
export async function serveFullOrganization(c: Context) {
  const res = await auth.handler(c.req.raw);
  if (!res.ok) return res;
  const org = (await res
    .clone()
    .json()
    .catch(() => null)) as { id?: string; invitations?: unknown[] } | null;
  if (!org?.id || !org.invitations?.length) return res;
  if (await canReadInvitations(c, org.id)) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify({ ...org, invitations: [] }), {
    status: res.status,
    headers,
  });
}
