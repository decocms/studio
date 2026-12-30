/**
 * Who is looking at the board, for a page that has no session of its own:
 * what the web app reads from `/api/auth` and `/api/config`.
 */
import type { BoardAppSession } from "@decocms/shared/task-board-app";
import { publicConfig } from "@/api/routes/public-config";
import { resolveRoleCapabilities } from "@/core/role-capabilities";
import {
  getUserId,
  requireOrganization,
  type StudioContext,
} from "@/core/studio-context";
import { boardCursor } from "./changes";

export async function readBoardSession(
  ctx: StudioContext,
): Promise<BoardAppSession> {
  const organization = requireOrganization(ctx);
  // Before anything is read, so that no change falls between the two.
  const changes = boardCursor(organization.id);
  const userId = getUserId(ctx);
  const role = organization.role ?? null;
  // A person sees every member, as on the web. A key, or a token narrowed to
  // some tools, needs the tool that lists them.
  const { isApiKeyPrincipal, oauthToolScopes } = ctx.boundAuth;
  const seesMembers =
    !(isApiKeyPrincipal || oauthToolScopes) ||
    (await ctx.access.fork().can("ORGANIZATION_MEMBER_LIST"));
  const [user, members, capabilities, projects] = await Promise.all([
    ctx.db
      .selectFrom("user")
      .select(["id", "name", "image"])
      .where("id", "=", userId ?? "")
      .executeTakeFirstOrThrow(),
    seesMembers
      ? ctx.db
          .selectFrom("member")
          .innerJoin("user", "user.id", "member.userId")
          .select(["user.id as userId", "user.name", "user.image"])
          .where("member.organizationId", "=", organization.id)
          .orderBy("member.createdAt", "asc")
          .orderBy("member.id", "asc")
          .execute()
      : [],
    role ? resolveRoleCapabilities(ctx.db, organization.id, role) : {},
    ctx.addressedProjects
      ? ctx.storage.virtualMcps.list(organization.id)
      : null,
  ]);
  return {
    organization: {
      id: organization.id,
      slug: organization.slug ?? "",
      name: organization.name ?? "",
    },
    user: { ...user, image: user.image ?? null },
    role,
    capabilities,
    members: members.map((member) => ({
      ...member,
      image: member.image ?? null,
    })),
    projects:
      ctx.addressedProjects?.flatMap((id) => {
        const project = projects?.find((one) => one.id === id);
        return project ? [{ id, title: project.title }] : [];
      }) ?? null,
    config: publicConfig(),
    changes,
  };
}
