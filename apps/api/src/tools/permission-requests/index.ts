/**
 * Permission requests by link. A member, usually a bot (a digital person with
 * its own role and token), asks for permissions it lacks and sends someone
 * the link. That person opens it in Studio and approves or denies:
 *
 * - `temporary_grant`: an API key owned by the requester, with exactly the
 *   requested permissions, expiring after the requested duration. The bot
 *   claims its value once with its own credential (never via the link).
 * - `role_grant`: the permissions are added to the requester's custom role.
 *
 * Whoever approves must already hold the permissions (no escalation) and do
 * it in their own browser session, never through an agent or a key. That can
 * be the requester for a temporary grant: their agent asks, and they approve
 * a key they could have created themselves.
 */

import {
  BOT_ROLE,
  BUILTIN_ROLES,
  hasAdminRole,
  rolesOf,
} from "@decocms/shared/auth/roles";
import { z } from "zod";
import { ForbiddenError } from "@/core/access-control";
import { ConflictError } from "@/core/conflict-error";
import { defineTool } from "@/core/define-tool";
import {
  getUserId,
  requireAuth,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";
import { posthog } from "@/posthog";
import { isProvisionalUserId } from "@/storage/channel-account-takeover";
import { DownstreamTokenStorage } from "@/storage/downstream-token";
import type { PermissionRequestView } from "@/storage/permission-requests";

/** How long a request can be decided. */
const REQUEST_TTL_MS = 7 * 24 * 60 * 60_000;
const DURATION_MINUTES_MAX = 7 * 24 * 60;

const RESOURCES_MAX = 10;
const CONNECTION_ID = /^conn_[\w-]{1,100}$/;
/** Connections that sign in with OAuth; an agent (VIRTUAL) or STDIO doesn't. */
const OAUTH_CONNECTION_TYPES = new Set(["HTTP", "SSE", "Websocket"]);

/**
 * What can be asked for: named tools on Studio (`self`) or on one connection
 * (`conn_…`), or every tool of a connection through `whole_connections`. No
 * `*` or `!` entries: an approver should see exactly what they grant, and a
 * wildcard over `self` or over every connection is never on offer.
 */
const PermissionsSchema = z.record(
  z
    .string()
    .regex(
      /^(self|conn_[\w-]{1,100})$/,
      'Use "self" for Studio tools, or a connection id like "conn_abc123".',
    ),
  z
    .array(
      z
        .string()
        .min(1)
        .max(200)
        .regex(
          /^[^*!]+$/,
          'List tool names, like ["VTEX_LIST_ORDERS"]: "*" and "!" are not accepted. Find names with CONNECTION_TOOLS_SEARCH, or put the connection id in `whole_connections` to ask for every tool of that connection.',
        ),
    )
    .min(1)
    .max(50),
);

const WholeConnectionsSchema = z
  .array(
    z
      .string()
      .regex(
        CONNECTION_ID,
        'A connection id like "conn_abc123". Studio tools ("self") are named one by one in `permissions`.',
      ),
  )
  .min(1)
  .max(RESOURCES_MAX)
  .describe(
    'Connection ids to ask for every tool of, including tools added later, e.g. ["conn_abc123"]. The approver sees "all tools of this connection". Use it when you need most of a connection\'s tools or can\'t see their names.',
  );

/** The map to store and grant: a whole connection is `{ conn_…: ["*"] }`. */
export function requestedPermissions(input: {
  permissions?: Record<string, string[]>;
  whole_connections?: string[];
}): Record<string, string[]> {
  const permissions = { ...input.permissions };
  for (const connection of input.whole_connections ?? []) {
    permissions[connection] = ["*"];
  }
  return permissions;
}

const CreateInputSchema = z
  .object({
    kind: z.enum(["temporary_grant", "role_grant"]),
    permissions: PermissionsSchema.optional().describe(
      'Tool names by resource: "self" for Studio tools, or a connection id, e.g. {"conn_abc123": ["VTEX_LIST_ORDERS", "VTEX_GET_ORDER"]}.',
    ),
    whole_connections: WholeConnectionsSchema.optional(),
    reason: z.string().trim().min(1).max(1000),
    duration_minutes: z
      .number()
      .int()
      .min(5)
      .max(DURATION_MINUTES_MAX)
      .optional()
      .describe("temporary_grant only: how long the key lasts. Default 60."),
  })
  .superRefine((input, issue) => {
    const resources = Object.keys(requestedPermissions(input)).length;
    if (resources === 0) {
      issue.addIssue({
        code: "custom",
        path: ["permissions"],
        message:
          'Ask for something: tool names in `permissions`, e.g. {"conn_abc123": ["VTEX_LIST_ORDERS"]}, or connection ids in `whole_connections`, e.g. ["conn_abc123"].',
      });
    } else if (resources > RESOURCES_MAX) {
      issue.addIssue({
        code: "custom",
        path: ["permissions"],
        message: `Ask for at most ${RESOURCES_MAX} resources ("self" and connections together); this asks for ${resources}. Split it into several requests.`,
      });
    }
  });

const RequestSchema = z.object({
  id: z.string(),
  kind: z.enum(["temporary_grant", "role_grant"]),
  permissions: z.record(z.string(), z.array(z.string())),
  reason: z.string(),
  duration_seconds: z.number().nullable(),
  target_role: z.string().nullable(),
  status: z.enum(["pending", "approved", "denied", "expired"]),
  expires_at: z.string(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
  requester: z.object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
  }),
  decided_by: z
    .object({ id: z.string(), name: z.string().nullable() })
    .nullable(),
  granted_key: z
    .object({
      id: z.string(),
      expires_at: z.string().nullable(),
      claimed: z.boolean(),
    })
    .nullable(),
});

const NOT_FOUND = "Permission request not found.";

async function caller(ctx: StudioContext) {
  requireAuth(ctx);
  const org = requireOrganization(ctx);
  await ctx.access.check();
  const userId = getUserId(ctx);
  if (!userId) throw new Error("Unable to determine user ID");
  return { userId, org };
}

/** The page where someone decides: a plain id, no secret in it. */
const linkOf = (ctx: StudioContext, orgSlug: string, id: string) =>
  `${ctx.baseUrl.replace(/\/+$/, "")}/permission-request/${encodeURIComponent(orgSlug)}/${encodeURIComponent(id)}`;

function audit(event: string, props: Record<string, unknown>) {
  console.info(
    JSON.stringify({ audit: `permission_request_${event}`, ...props }),
  );
  posthog.capture({
    distinctId: String(
      props.actor_user_id ?? props.organization_id ?? "unknown",
    ),
    event: `permission_request_${event}`,
    ...(typeof props.organization_id === "string"
      ? { groups: { organization: props.organization_id } }
      : {}),
    properties: props,
  });
}

export const PERMISSION_REQUEST_CREATE = defineTool({
  name: "PERMISSION_REQUEST_CREATE",
  description:
    'Ask for permissions you don\'t have and get a link to send to someone who has them (in any channel), or to the person you act for, who can approve a temporary_grant for permissions they hold. Name the exact tools in `permissions`: "self" for Studio tools, or a connection id, e.g. {"conn_abc123": ["VTEX_LIST_ORDERS", "VTEX_GET_ORDER"]}. The hosted CMS\'s keys go under "self" too: {"self": ["CMS_PUBLISH"]} to publish a draft or roll a site back. Find tool names and connection ids with CONNECTION_TOOLS_SEARCH (it only shows connections you can already use) and COLLECTION_CONNECTIONS_LIST. When you need most of a connection\'s tools or can\'t see their names, ask for all of them with `whole_connections`: ["conn_abc123"]. "*" is never accepted. `temporary_grant`: once approved, claim a short-lived API key with exactly those permissions through PERMISSION_REQUEST_CLAIM_KEY. `role_grant`: once approved, they\'re added to your own custom role for good. Say why in `reason`; the approver reads it. Send the returned `url` to the approver: it is the page where they approve. For a connection you created and sent its connect link for, look in PERMISSION_REQUEST_LIST `mine` first: whoever connected it may already have approved every tool of it for you.',
  annotations: {
    title: "Request Permissions",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: CreateInputSchema,
  outputSchema: z.object({
    id: z.string(),
    url: z.string(),
    expires_at: z.string(),
  }),
  handler: async (input, ctx) => {
    const { userId, org } = await caller(ctx);
    const permissions = requestedPermissions(input);
    let targetRole: string | null = null;
    if (input.kind === "role_grant") {
      // The caller's role in this org (the URL's), not the session's active one.
      const role = ctx.access.getRole() ?? null;
      const single = role && !role.includes(",") ? role.trim() : null;
      if (
        !single ||
        BUILTIN_ROLES.includes(single as (typeof BUILTIN_ROLES)[number]) ||
        !(await ctx.storage.permissionRequests.customRoleExists(org.id, single))
      ) {
        throw new Error(
          "Only a member with one custom role can ask to extend it. Ask for a temporary_grant instead.",
        );
      }
      targetRole = single;
    }
    await ctx.storage.permissionRequests.purgeExpiredKeys(org.id);
    const expiresAt = new Date(Date.now() + REQUEST_TTL_MS);
    const id = await ctx.storage.permissionRequests.create({
      organizationId: org.id,
      requesterUserId: userId,
      kind: input.kind,
      permissions,
      reason: input.reason,
      durationSeconds:
        input.kind === "temporary_grant"
          ? (input.duration_minutes ?? 60) * 60
          : null,
      targetRole,
      expiresAt,
    });
    audit("created", {
      organization_id: org.id,
      actor_user_id: userId,
      request_id: id,
      kind: input.kind,
      permissions,
    });
    return {
      id,
      url: linkOf(ctx, org.slug ?? org.id, id),
      expires_at: expiresAt.toISOString(),
    };
  },
});

export const PERMISSION_REQUEST_GET = defineTool({
  name: "PERMISSION_REQUEST_GET",
  description:
    "Read a permission request: who asks, for what, why, for how long, and whether it was approved, denied or expired. Poll it after sending the link.",
  annotations: {
    title: "Get Permission Request",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ id: z.string().min(1).max(100) }),
  outputSchema: z.object({
    request: RequestSchema,
    /** Whether the caller may decide it (holds the permissions; see mayApprove). */
    can_decide: z.boolean(),
    /**
     * role_grant only, for an owner or admin (who can see roles anyway): what
     * the role grants today, so the page can show before and after.
     */
    target_role_permissions: z
      .record(z.string(), z.array(z.string()))
      .nullable(),
  }),
  handler: async (input, ctx) => {
    const { userId, org } = await caller(ctx);
    const request = await ctx.storage.permissionRequests.get(org.id, input.id);
    if (!request) throw new Error(NOT_FOUND);
    const target_role_permissions =
      request.kind === "role_grant" &&
      request.target_role &&
      hasAdminRole(ctx.access.getRole())
        ? await ctx.storage.permissionRequests.rolePermissions(
            org.id,
            request.target_role,
          )
        : null;
    return {
      request,
      target_role_permissions,
      can_decide:
        request.status === "pending" &&
        ctx.auth.method === "session" &&
        (await mayApprove(ctx, request, userId)),
    };
  },
});

export const PERMISSION_REQUEST_LIST = defineTool({
  name: "PERMISSION_REQUEST_LIST",
  description:
    "List permission requests: your own (`mine`), or the pending ones others sent that you can decide (`to_decide`). Newest first. Connecting a connection you created, through its link, can approve one for you: claim its key with PERMISSION_REQUEST_CLAIM_KEY.",
  annotations: {
    title: "List Permission Requests",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({
    scope: z.enum(["mine", "to_decide"]),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  outputSchema: z.object({ requests: z.array(RequestSchema) }),
  handler: async (input, ctx) => {
    const { userId, org } = await caller(ctx);
    const ids = await ctx.storage.permissionRequests.listIds(
      org.id,
      userId,
      input.scope === "mine" ? "mine" : "others",
      input.limit,
    );
    const requests: PermissionRequestView[] = [];
    for (const id of ids) {
      const request = await ctx.storage.permissionRequests.get(org.id, id);
      if (!request) continue;
      if (
        input.scope === "to_decide" &&
        (ctx.auth.method !== "session" ||
          !(await mayApprove(ctx, request, userId)))
      ) {
        continue;
      }
      requests.push(request);
    }
    return { requests };
  },
});

/** Whether the caller holds what the request grants, and may grant it that way. */
async function mayApprove(
  ctx: StudioContext,
  request: PermissionRequestView,
  userId: string,
): Promise<boolean> {
  if (request.requester.id === userId) {
    // Only a key they could create themselves; never their own role.
    return (
      request.kind === "temporary_grant" &&
      (await ctx.access.can("API_KEY_CREATE")) &&
      (await ctx.access.canGrant(request.permissions))
    );
  }
  // The approver's role in this org (the URL's), not the session's active one.
  if (request.kind === "role_grant" && !hasAdminRole(ctx.access.getRole())) {
    return false;
  }
  return ctx.access.canGrant(request.permissions);
}

export const PERMISSION_REQUEST_DECIDE = defineTool({
  name: "PERMISSION_REQUEST_DECIDE",
  description:
    "Approve or deny a permission request. Approving needs the permissions yourself (and owner or admin for a role_grant), from your own Studio session. The requester can decide their own temporary_grant only, and only if they could create that API key themselves.",
  annotations: {
    title: "Decide Permission Request",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    id: z.string().min(1).max(100),
    decision: z.enum(["approve", "deny"]),
  }),
  outputSchema: z.object({ request: RequestSchema }),
  handler: async (input, ctx) => {
    const { userId, org } = await caller(ctx);
    // A link pasted into a prompt must not be approved by an agent or a key.
    if (ctx.auth.method !== "session") {
      throw new ForbiddenError(
        "Decide permission requests from Studio, signed in.",
      );
    }
    const request = await ctx.storage.permissionRequests.get(org.id, input.id);
    if (!request) throw new Error(NOT_FOUND);
    if (request.status !== "pending") {
      throw new ConflictError(`This request is already ${request.status}.`);
    }
    const own = request.requester.id === userId;
    if (
      (own || input.decision === "approve") &&
      !(await mayApprove(ctx, request, userId))
    ) {
      throw new ForbiddenError(
        own
          ? "Send this link to someone else: you can approve your own request only for a temporary key with permissions you hold, and only if you can create API keys."
          : request.kind === "role_grant"
            ? "Only an owner or admin who holds these permissions can add them to a role."
            : "You can only grant permissions you hold yourself.",
      );
    }
    if (
      input.decision === "approve" &&
      request.kind === "role_grant" &&
      (await ctx.storage.permissionRequests.memberRole(
        org.id,
        request.requester.id,
      )) !== request.target_role
    ) {
      throw new ConflictError(
        "The requester no longer has the role this request would extend. Ask for a new link.",
      );
    }

    const decided = await ctx.storage.permissionRequests.decide(
      org.id,
      request.id,
      {
        status: input.decision === "approve" ? "approved" : "denied",
        decidedBy: userId,
      },
    );
    if (!decided) {
      throw new ConflictError(
        "Someone decided this request first, or it expired.",
      );
    }

    if (input.decision === "approve") {
      try {
        if (request.kind === "temporary_grant") {
          await mintKey(ctx, org, request);
        } else if (
          !request.target_role ||
          !(await ctx.storage.permissionRequests.addToRole(
            org.id,
            request.target_role,
            request.permissions,
          ))
        ) {
          throw new Error(
            `The role "${request.target_role}" no longer exists.`,
          );
        }
      } catch (err) {
        await ctx.storage.permissionRequests.reopen(org.id, request.id);
        throw err;
      }
    }

    audit(input.decision === "approve" ? "approved" : "denied", {
      organization_id: org.id,
      actor_user_id: userId,
      request_id: request.id,
      requester_user_id: request.requester.id,
      kind: request.kind,
      permissions: request.permissions,
      target_role: request.target_role,
    });
    const updated = await ctx.storage.permissionRequests.get(
      org.id,
      request.id,
    );
    if (!updated) throw new Error(NOT_FOUND);
    return { request: updated };
  },
});

const NOT_GRANTED = { granted: false, request_id: null, grantee: null };

export const PERMISSION_REQUEST_GRANT_CONNECTION = defineTool({
  name: "PERMISSION_REQUEST_GRANT_CONNECTION",
  description:
    "Right after you connect a connection a bot created (through the link it sent you), give that bot every tool of it for 7 days, as approving its permission request would. A pending request of the bot for that connection alone is approved (for the whole connection, 7 days) instead of making another, and a grant with more than a day left is kept. Never for a connection to this Studio itself. Only from your own Studio session, and only if you could approve that request; otherwise nothing is granted.",
  annotations: {
    title: "Grant Connection To Its Creator",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({ connection_id: z.string().regex(CONNECTION_ID) }),
  outputSchema: z.object({
    granted: z.boolean(),
    request_id: z.string().nullable(),
    grantee: z
      .object({ id: z.string(), name: z.string().nullable() })
      .nullable(),
  }),
  handler: async (input, ctx) => {
    const { userId, org } = await caller(ctx);
    // As for deciding: a person in their own browser, never an agent or a key.
    if (ctx.auth.method !== "session") {
      throw new ForbiddenError("Grant access from Studio, signed in.");
    }
    const connection = await ctx.storage.permissionRequests.connectionForGrant(
      org.id,
      input.connection_id,
    );
    if (!connection) throw new Error("Connection not found.");
    const botId = connection.createdBy;
    if (
      botId === userId ||
      !rolesOf(connection.creatorRole).includes(BOT_ROLE) ||
      connection.status === "inactive" ||
      !OAUTH_CONNECTION_TYPES.has(connection.type) ||
      (await isProvisionalUserId(ctx.db, botId))
    ) {
      return NOT_GRANTED;
    }
    // Connected through OAuth, and not to this Studio: a Studio token would
    // hand the bot the person's own access to all of it.
    const token = await new DownstreamTokenStorage(ctx.db, ctx.vault).get(
      input.connection_id,
    );
    if (
      !token ||
      (await ctx.storage.permissionRequests.isStudioAccessToken(
        token.accessToken,
      ))
    ) {
      return NOT_GRANTED;
    }
    const permissions = { [input.connection_id]: ["*"] };
    // What approving the bot's request for it needs (see mayApprove).
    if (!(await ctx.access.canGrant(permissions))) return NOT_GRANTED;

    const { id, mint, undo } =
      await ctx.storage.permissionRequests.approveConnectionGrant({
        organizationId: org.id,
        requesterUserId: botId,
        connectionId: input.connection_id,
        decidedBy: userId,
        reason: "Connected through the link sent for it.",
        durationSeconds: DURATION_MINUTES_MAX * 60,
        expiresAt: new Date(Date.now() + REQUEST_TTL_MS),
      });
    const request = await ctx.storage.permissionRequests.get(org.id, id);
    if (!request) throw new Error(NOT_FOUND);
    if (mint) {
      try {
        await mintKey(ctx, org, request);
      } catch (err) {
        await ctx.storage.permissionRequests.undoConnectionGrant(
          org.id,
          id,
          undo,
        );
        throw err;
      }
      audit("approved", {
        organization_id: org.id,
        actor_user_id: userId,
        request_id: id,
        requester_user_id: botId,
        kind: request.kind,
        permissions: request.permissions,
        via: "connect",
      });
    }
    return {
      granted: true,
      request_id: id,
      grantee: { id: botId, name: request.requester.name },
    };
  },
});

/** The requester's key: exactly the requested permissions, for the duration. */
async function mintKey(
  ctx: StudioContext,
  org: { id: string; slug?: string; name?: string },
  request: PermissionRequestView,
): Promise<void> {
  // What `boundAuth.apiKey.create` refuses: this key isn't the caller's.
  if (await isProvisionalUserId(ctx.db, request.requester.id)) {
    throw new ForbiddenError("This account can't create API keys.");
  }
  const created = await ctx.authInstance.api.createApiKey({
    body: {
      name: `Permission request ${request.id}`,
      userId: request.requester.id,
      permissions: request.permissions,
      expiresIn: request.duration_seconds ?? 3600,
      metadata: {
        // Which org the key is for; never the approver's role.
        organization: { id: org.id, slug: org.slug, name: org.name },
        permissionRequestId: request.id,
      },
    },
  });
  try {
    await ctx.storage.permissionRequests.attachKey(org.id, request.id, {
      id: created.id,
      encrypted: await ctx.vault.encrypt(created.key),
      expiresAt: created.expiresAt ? new Date(created.expiresAt) : null,
    });
  } catch (err) {
    // Not recorded on the request: it must not stay valid.
    await ctx.storage.permissionRequests.revokeKey(created.id);
    throw err;
  }
}

export const PERMISSION_REQUEST_CLAIM_KEY = defineTool({
  name: "PERMISSION_REQUEST_CLAIM_KEY",
  description:
    "Take the API key an approved temporary_grant minted for you. Only the requester can, and only once: store it, it isn't shown again. Use it as the Bearer token until it expires.",
  annotations: {
    title: "Claim Granted Key",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({ id: z.string().min(1).max(100) }),
  outputSchema: z.object({
    api_key: z.string(),
    expires_at: z.string().nullable(),
  }),
  handler: async (input, ctx) => {
    const { userId, org } = await caller(ctx);
    const request = await ctx.storage.permissionRequests.get(org.id, input.id);
    if (!request || request.requester.id !== userId) throw new Error(NOT_FOUND);
    const encrypted = await ctx.storage.permissionRequests.claimKey(
      org.id,
      request.id,
      userId,
    );
    if (!encrypted) {
      throw new ConflictError(
        request.status === "approved"
          ? "This key was already claimed."
          : `This request is ${request.status}: there is no key to claim.`,
      );
    }
    return {
      api_key: await ctx.vault.decrypt(encrypted),
      expires_at: request.granted_key?.expires_at ?? null,
    };
  },
});
