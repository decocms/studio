import { sql, type Kysely, type Transaction } from "kysely";
import { isAlreadyMemberError } from "./is-already-member-error";
import { isOrgArchived } from "@decocms/shared/organization/org-archived";
import { OrganizationDomainStorage } from "../storage/organization-domains";
import type { Database, OrganizationDomain } from "../storage/types";
import {
  defaultOrgNameForUser,
  domainDisplayName,
  domainToOrgSlug,
  emailDomainOf,
  isDiscoverableDomainRecord,
  isVerifiedCorporateUser,
} from "./org-assurance-policy";

const MAX_CREATE_ATTEMPTS = 5;

type DatabaseExecutor = Kysely<Database> | Transaction<Database>;

const ORG_NAME_TECH_SUFFIXES = [
  "labs",
  "agent",
  "studio",
  "workspace",
  "systems",
  "core",
  "cloud",
  "works",
];

const ORG_NAME_BR_SUFFIXES = [
  "capybara",
  "guarana",
  "deco",
  "samba",
  "feijoada",
  "capoeira",
  "carnival",
];

export interface AssuredUser {
  id: string;
  email: string;
  name?: string | null;
  emailVerified?: boolean;
}

export interface AuthOrganizationApi {
  createOrganization(input: {
    body: { name: string; slug: string; userId: string };
  }): Promise<unknown>;
  addMember(input: {
    body: { userId: string; role: string; organizationId: string };
  }): Promise<unknown>;
}

export interface EnsuredOrganization {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
}

export interface DomainOrganizationCandidate extends EnsuredOrganization {
  joinMode: "request";
}

export type EnsureOrganizationResult =
  | {
      status: "created";
      organization: EnsuredOrganization;
      domain: string | null;
      createdVia: string;
    }
  | {
      status: "already_has_organization";
      organization: EnsuredOrganization;
      domain: string | null;
    }
  | {
      /**
       * The user had one or more pending invitations addressed to their email
       * and was placed into those orgs at signup. An invitation is the only
       * thing that grants membership here; an email domain never does.
       */
      status: "joined_via_invitation";
      organization: EnsuredOrganization;
      organizations: EnsuredOrganization[];
      domain: string | null;
      createdVia: string;
    }
  | {
      /**
       * Orgs claim the user's domain. They are offered, never joined: the
       * user asks and an admin approves.
       */
      status: "ambiguous";
      domain: string;
      organizations: DomainOrganizationCandidate[];
    }
  | {
      status: "skipped";
      reason: "auto-create-disabled" | "no-safe-domain-action";
      domain: string | null;
    };

export interface EnsureUserOrganizationOptions {
  db: Kysely<Database>;
  authApi: AuthOrganizationApi;
  user: AssuredUser;
  allowCreate: boolean;
  createdVia: string;
}

export async function ensureUserOrganization(
  options: EnsureUserOrganizationOptions,
): Promise<EnsureOrganizationResult> {
  const { db, authApi, user, allowCreate, createdVia } = options;
  const domain = emailDomainOf(user.email);

  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`user-org:${user.id}`})::bigint)`.execute(
      trx,
    );

    const existingOrganization = await getExistingUserOrganization(
      trx,
      user.id,
    );
    if (existingOrganization) {
      await repairMissingDomainClaimForExistingOrganization(
        trx,
        user,
        domain,
        existingOrganization,
      );

      return {
        status: "already_has_organization",
        organization: existingOrganization,
        domain,
      };
    }

    return ensureUserOrganizationInTransaction({
      db: trx,
      authApi,
      user,
      allowCreate,
      createdVia,
      domain,
    });
  });
}

async function ensureUserOrganizationInTransaction(options: {
  db: Transaction<Database>;
  authApi: AuthOrganizationApi;
  user: AssuredUser;
  allowCreate: boolean;
  createdVia: string;
  domain: string | null;
}): Promise<EnsureOrganizationResult> {
  const { db, authApi, user, allowCreate, createdVia, domain } = options;

  // Only pre-authorized (bulk-migrated) invitations; see migration 188.
  const invited = await acceptPendingInvitations(db, authApi, user);
  if (invited.length > 0) {
    return {
      status: "joined_via_invitation",
      organization: invited[0]!,
      organizations: invited,
      domain,
      createdVia,
    };
  }

  if (isVerifiedCorporateUser(user) && domain) {
    const domainStorage = new OrganizationDomainStorage(db);
    const domainRecords = await domainStorage.getAllByDomain(domain);
    const candidates = await getOrganizationsForDomainRecords(
      db,
      domainRecords,
    );

    if (candidates.length > 0) {
      return { status: "ambiguous", domain, organizations: candidates };
    }

    if (!allowCreate) {
      return { status: "skipped", reason: "auto-create-disabled", domain };
    }

    await sql`select pg_advisory_xact_lock(hashtext(${domain})::bigint)`.execute(
      db,
    );

    const lockedDomainStorage = new OrganizationDomainStorage(db);
    const lockedDomainRecords =
      await lockedDomainStorage.getAllByDomain(domain);
    const lockedCandidates = await getOrganizationsForDomainRecords(
      db,
      lockedDomainRecords,
    );

    if (lockedCandidates.length > 0) {
      return {
        status: "ambiguous",
        domain,
        organizations: lockedCandidates,
      };
    }

    const created = await createOrganizationWithRetries(authApi, {
      name: domainDisplayName(domain),
      baseSlug: domainToOrgSlug(domain),
      userId: user.id,
    });

    // Same-domain signups ask to join; an admin approves them.
    await lockedDomainStorage.add(created.id, domain, {
      joinMode: "request",
      verificationStatus: "verified",
      verificationMethod: "email",
    });

    const organization = await getOrganization(db, created.id);
    if (!organization) {
      throw new Error("Created organization could not be loaded");
    }

    return { status: "created", organization, domain, createdVia };
  }

  if (!allowCreate) {
    return { status: "skipped", reason: "auto-create-disabled", domain };
  }

  const created = await createNamedOrganization(authApi, {
    baseName: defaultOrgNameForUser(user),
    userId: user.id,
  });
  const organization = await getOrganization(db, created.id);
  if (!organization) {
    throw new Error("Created organization could not be loaded");
  }

  return { status: "created", organization, domain, createdVia };
}

async function repairMissingDomainClaimForExistingOrganization(
  db: Transaction<Database>,
  user: AssuredUser,
  domain: string | null,
  organization: EnsuredOrganization,
): Promise<void> {
  if (!domain || !isVerifiedCorporateUser(user)) {
    return;
  }

  if (organization.slug !== domainToOrgSlug(domain)) {
    return;
  }

  const domainStorage = new OrganizationDomainStorage(db);
  const existingDomainRecords = await domainStorage.getAllByDomain(domain);
  if (existingDomainRecords.length > 0) {
    return;
  }

  // Repairs retries after org creation succeeded but adding the domain claim failed.
  await domainStorage.add(organization.id, domain, {
    joinMode: "request",
    verificationStatus: "verified",
    verificationMethod: "email",
  });
}

async function getExistingUserOrganization(
  db: DatabaseExecutor,
  userId: string,
): Promise<EnsuredOrganization | null> {
  const existing = await db
    .selectFrom("member")
    .innerJoin("organization", "organization.id", "member.organizationId")
    .select([
      "organization.id as id",
      "organization.name as name",
      "organization.slug as slug",
      "organization.logo as logo",
      "organization.metadata as metadata",
    ])
    .where("member.userId", "=", userId)
    .orderBy("member.createdAt", "asc")
    .execute();

  const activeOrganization = existing.find(
    (organization) => !isOrgArchived(organization),
  );
  if (!activeOrganization) {
    return null;
  }

  const { metadata: _metadata, ...organization } = activeOrganization;
  return organization;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s_-]+/g, "")
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function getRandomSuffix(): string {
  const suffixes =
    Math.random() < 0.5 ? ORG_NAME_TECH_SUFFIXES : ORG_NAME_BR_SUFFIXES;
  return suffixes[Math.floor(Math.random() * suffixes.length)]!;
}

function asCreatedOrg(result: unknown): { id: string } {
  if (
    result &&
    typeof result === "object" &&
    "id" in result &&
    typeof result.id === "string"
  ) {
    return { id: result.id };
  }

  throw new Error("Failed to create organization");
}

function isOrganizationConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    "body" in error &&
    (error as { body?: { code?: string } }).body?.code ===
      "ORGANIZATION_ALREADY_EXISTS"
  );
}

async function getOrganization(
  db: DatabaseExecutor,
  organizationId: string,
): Promise<EnsuredOrganization | null> {
  return (
    (await db
      .selectFrom("organization")
      .select(["id", "name", "slug", "logo"])
      .where("id", "=", organizationId)
      .executeTakeFirst()) ?? null
  );
}

async function getOrganizationsForDomainRecords(
  db: DatabaseExecutor,
  records: OrganizationDomain[],
): Promise<DomainOrganizationCandidate[]> {
  const visibleRecords = records.filter(
    (record): record is OrganizationDomain & { joinMode: "request" } =>
      isDiscoverableDomainRecord(record),
  );

  if (visibleRecords.length === 0) {
    return [];
  }

  const organizations = await db
    .selectFrom("organization")
    .select(["id", "name", "slug", "logo", "metadata"])
    .where(
      "id",
      "in",
      visibleRecords.map((record) => record.organizationId),
    )
    .execute();
  const organizationsById = new Map(
    organizations.map((organization) => [organization.id, organization]),
  );

  return visibleRecords.flatMap((record) => {
    const organization = organizationsById.get(record.organizationId);
    if (!organization) {
      return [];
    }
    if (isOrgArchived(organization)) {
      return [];
    }

    const { metadata: _metadata, ...activeOrganization } = organization;
    return [{ ...activeOrganization, joinMode: record.joinMode }];
  });
}

/**
 * Claim every auto-accept invitation for this email; oldest first becomes active.
 *
 * Member row is written before the invitation is marked accepted, because
 * `addMember` runs outside `db`'s transaction: a rollback then leaves a
 * membership with a pending invitation, which the next call re-accepts.
 *
 * Raw SQL because Better Auth owns `invitation` and it is not in the Kysely types.
 */
async function acceptPendingInvitations(
  db: DatabaseExecutor,
  authApi: AuthOrganizationApi,
  user: AssuredUser,
): Promise<EnsuredOrganization[]> {
  const pending = await sql<{
    invitationId: string;
    role: string | null;
    id: string;
    name: string;
    slug: string;
    logo: string | null;
    metadata: unknown;
  }>`
    select i.id as "invitationId", i.role,
           o.id, o.name, o.slug, o.logo, o.metadata
    from invitation i
    join organization o on o.id = i."organizationId"
    where lower(i.email) = lower(${user.email})
      and i.status = 'pending'
      and i."autoAccept" = true
      and i."expiresAt" > now()
    order by i."createdAt" asc
  `.execute(db);

  const joined: EnsuredOrganization[] = [];

  for (const row of pending.rows) {
    if (isOrgArchived(row)) {
      continue;
    }

    const { invitationId, role, metadata: _metadata, ...organization } = row;
    await addMemberIdempotent(
      authApi,
      user.id,
      organization.id,
      role ?? "user",
    );

    await sql`
      update invitation set status = 'accepted' where id = ${invitationId}
    `.execute(db);

    joined.push(organization);
  }

  return joined;
}

export async function addMemberIdempotent(
  authApi: AuthOrganizationApi,
  userId: string,
  organizationId: string,
  role = "user",
): Promise<void> {
  try {
    await authApi.addMember({
      body: { userId, role, organizationId },
    });
  } catch (error) {
    if (!isAlreadyMemberError(error)) {
      throw error;
    }
  }
}

/**
 * A new org owned by `userId`, named "<baseName> <suffix>" as at signup. Better
 * Auth's create hooks seed it (`seedOrgDb`).
 */
export function createNamedOrganization(
  authApi: AuthOrganizationApi,
  input: { baseName: string; userId: string },
): Promise<{ id: string }> {
  const name = `${input.baseName} ${getRandomSuffix()}`;
  return createOrganizationWithRetries(authApi, {
    name,
    baseSlug: slugify(name),
    userId: input.userId,
  });
}

async function createOrganizationWithRetries(
  authApi: AuthOrganizationApi,
  input: { name: string; baseSlug: string; userId: string },
): Promise<{ id: string }> {
  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
    const suffix =
      attempt === 0 ? "" : `-${Math.random().toString(36).slice(2, 6)}`;

    try {
      return asCreatedOrg(
        await authApi.createOrganization({
          body: {
            name: input.name,
            slug: `${input.baseSlug}${suffix}`,
            userId: input.userId,
          },
        }),
      );
    } catch (error) {
      if (
        !isOrganizationConflict(error) ||
        attempt === MAX_CREATE_ATTEMPTS - 1
      ) {
        throw error;
      }
    }
  }

  throw new Error("Failed to create organization");
}
