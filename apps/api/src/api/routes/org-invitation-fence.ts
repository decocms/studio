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

/** The caller's role in `orgId` when it may read invitations, else null. */
async function invitationReaderRole(
  c: Context,
  orgId: string,
): Promise<string | null> {
  try {
    const ctx = await ContextFactory.create(c.req.raw);
    const userId = ctx.auth.user?.id;
    if (!userId || scopedToAnotherOrganization(ctx, orgId)) return null;
    const role = await memberRole(c, ctx.db, userId, orgId);
    if (!role) return null;
    ctx.access.setOrganizationId(orgId);
    ctx.access.setRole(role);
    await ctx.access.check(...INVITATION_READ_TOOLS);
    return role;
  } catch {
    return null;
  }
}

const roleList = (role: unknown) =>
  String(role ?? "")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);

/** `GET /api/auth/organization/list-invitations`: 403 unless the caller may read invitations. */
export async function fenceListInvitations(c: Context, next: Next) {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  // The endpoint's own resolution; without a session or org it answers 401/400 itself.
  const orgId =
    c.req.query("organizationId") || session?.session.activeOrganizationId;
  if (!session || !orgId) return next();
  const role = await invitationReaderRole(c, orgId);
  if (!role) return c.json({ error: "Forbidden" }, 403);
  // Better Auth 1.7 serves this only to roles holding `invitation: ["create"]`
  // (Studio's custom roles grant tools instead), so the list is read here.
  // Like Better Auth, invitations to the creator role (owner) are shown only
  // to owners.
  return c.json(await invitationsFor(orgId, role));
}

/**
 * The org's invitations as Better Auth lists them, for a reader Studio
 * allowed: invitations to the creator role (owner) only for owners.
 */
async function invitationsFor(orgId: string, role: string) {
  return visibleTo(await orgInvitations(orgId), role);
}

async function orgInvitations(orgId: string) {
  const { adapter } = await auth.$context;
  return adapter.findMany<{ role?: unknown }>({
    model: "invitation",
    where: [{ field: "organizationId", value: orgId }],
  });
}

function visibleTo<T extends { role?: unknown }>(
  invitations: T[],
  role: string,
) {
  return roleList(role).includes("owner")
    ? invitations
    : invitations.filter((i) => !roleList(i.role).includes("owner"));
}

/**
 * `GET /api/auth/organization/get-full-organization`: every member's app shell
 * reads it, so it stays open; `invitations` holds the org's invitations for
 * callers who may read them and is empty for everyone else.
 */
export async function serveFullOrganization(c: Context) {
  const res = await auth.handler(c.req.raw);
  if (!res.ok) return res;
  const org = (await res
    .clone()
    .json()
    .catch(() => null)) as { id?: string; invitations?: unknown[] } | null;
  if (!org?.id) return res;
  // Better Auth 1.7 keeps invitations to roles holding `invitation:
  // ["create"]`; Studio's rule is the tools in INVITATION_READ_TOOLS, so the
  // list is filled or emptied here.
  const all = await orgInvitations(org.id);
  if (all.length === 0) return res;
  const role = await invitationReaderRole(c, org.id);
  const invitations = role ? visibleTo(all, role) : [];
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify({ ...org, invitations }), {
    status: res.status,
    headers,
  });
}
