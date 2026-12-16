/**
 * Organization reads for bearer principals Better Auth holds no session for
 * (MCP OAuth access tokens, Studio JWTs). Its organization endpoints require
 * a session, and the API key plugin rejects the bearer, so these mirror
 * `listOrganizations` and `getFullOrganization` through Better Auth's own
 * adapter to keep the same result shapes.
 */
import { ForbiddenError } from "./access-control";
import type {
  BetterAuthInstance,
  GetFullOrganizationResult,
  ListOrganizationsResult,
} from "./studio-context";

type FullOrganization = NonNullable<GetFullOrganizationResult>;
type MemberWithUser = FullOrganization["members"][number];

/** Rows per query, and the most memberships one list reads. Without an
 *  explicit limit the adapter stops at its default page, in no set order. */
const MEMBERSHIP_PAGE_SIZE = 500;
const MAX_LISTED_MEMBERSHIPS = 10_000;

export async function listOrganizationsForUser(
  auth: BetterAuthInstance,
  userId: string,
): Promise<ListOrganizationsResult> {
  const { adapter } = await auth.$context;
  const organizations: ListOrganizationsResult = [];
  let after: string | undefined;
  for (let read = 0; ; ) {
    if (read >= MAX_LISTED_MEMBERSHIPS) {
      console.warn(
        `[auth] organization list for user ${userId} stopped at ${MAX_LISTED_MEMBERSHIPS} memberships`,
      );
      break;
    }
    const members = await adapter.findMany<{
      id: string;
      organizationId: string;
    }>({
      model: "member",
      where: [
        { field: "userId", value: userId },
        ...(after
          ? [{ field: "id", operator: "gt" as const, value: after }]
          : []),
      ],
      sortBy: { field: "id", direction: "asc" },
      limit: MEMBERSHIP_PAGE_SIZE,
    });
    // One `in` query per page: the adapter's `join` falls back to a lookup
    // per row.
    const orgs =
      members.length > 0
        ? await adapter.findMany<ListOrganizationsResult[number]>({
            model: "organization",
            where: [
              {
                field: "id",
                operator: "in",
                value: members.map((member) => member.organizationId),
              },
            ],
            limit: members.length,
          })
        : [];
    read += members.length;
    const orgById = new Map(orgs.map((org) => [org.id, org]));
    for (const member of members) {
      const org = orgById.get(member.organizationId);
      if (org) organizations.push(org);
    }
    if (members.length < MEMBERSHIP_PAGE_SIZE) break;
    after = members[members.length - 1]?.id;
  }
  return organizations;
}

/**
 * The organization with its members and invitations, for a member of it.
 * Membership is checked before the lookup so a non-member learns nothing
 * about whether the organization exists.
 */
export async function getFullOrganizationForUser(
  auth: BetterAuthInstance,
  userId: string,
  organizationId: string,
): Promise<GetFullOrganizationResult> {
  const { adapter } = await auth.$context;
  const membership = await adapter.findOne({
    model: "member",
    where: [
      { field: "userId", value: userId },
      { field: "organizationId", value: organizationId },
    ],
  });
  if (!membership) {
    throw new ForbiddenError("You are not a member of this organization");
  }

  const result = await adapter.findOne<
    Omit<FullOrganization, "members" | "invitations"> & {
      member: Omit<MemberWithUser, "user">[];
      invitation: FullOrganization["invitations"];
    }
  >({
    model: "organization",
    where: [{ field: "id", value: organizationId }],
    join: { invitation: true, member: true },
  });
  if (!result) return null;

  const { invitation: invitations, member: members, ...org } = result;
  const users =
    members.length > 0
      ? await adapter.findMany<MemberWithUser["user"]>({
          model: "user",
          where: [
            {
              field: "id",
              value: members.map((m) => m.userId),
              operator: "in",
            },
          ],
          limit: members.length,
        })
      : [];
  const userById = new Map(users.map((user) => [user.id, user]));
  const membersWithUsers = members.flatMap((member) => {
    const user = userById.get(member.userId);
    return user
      ? [
          {
            ...member,
            user: {
              id: user.id,
              name: user.name,
              email: user.email,
              image: user.image,
            },
          },
        ]
      : [];
  });
  return { ...org, invitations, members: membersWithUsers };
}
