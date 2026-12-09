/**
 * What both connect links share: the standard login first, the org the link
 * names (the visitor must be a member), and an optional channel claim
 * (`?claim=`) that links the bot's account (a WhatsApp number) to the person.
 * A claim for an org Studio made for that account, before anyone signed in,
 * also makes the visitor its owner.
 */
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ConnectScreen } from "@/components/connect-screen";
import { useT } from "@/i18n/use-t.ts";
import { activeOrganizationQueryOptions } from "@/lib/active-organization";
import { authClient } from "@/lib/auth-client";
import { channelName } from "@/lib/channel-accounts";
import { KEYS } from "@/lib/query-keys";
import { callStudioTool, StudioToolError } from "@/lib/studio-tools";
import { ProjectContextProvider } from "@/sdk";

export function CenteredSpinner() {
  const t = useT();
  return (
    <div className="flex min-h-dvh w-full items-center justify-center bg-background">
      <Spinner
        className="size-5 text-muted-foreground"
        label={t("common.loading")}
      />
    </div>
  );
}

export function LinkUnavailable({ notMember }: { notMember: boolean }) {
  const t = useT();
  return (
    <ConnectScreen
      problem="unavailable"
      logo={null}
      title={t("common.connectLink.unavailableTitle")}
      footer={t(
        notMember
          ? "common.connectLink.notMember"
          : "common.connectLink.unavailable",
      )}
    />
  );
}

/**
 * Enter the org with the link's claim. The server only allows it for an org
 * Studio made for the claim's channel account, still held by its provisional
 * user; any other answer leaves the visitor outside.
 */
async function acceptChannelClaim(org: string, claimId: string): Promise<void> {
  const res = await fetch(
    `/api/_me/channel-claims/${encodeURIComponent(claimId)}/accept`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ org }),
    },
  );
  if (!res.ok) throw new Error(`Connect link refused (${res.status})`);
}

/** Signed out: the standard login, which comes back to `next`. Then the org. */
export function ConnectOrgGate({
  org,
  claim,
  next,
  children,
}: {
  org: string;
  /** The link's `?claim=`, which may make a non-member the org's owner. */
  claim: string | undefined;
  /** This link, as login should return to it. */
  next: string;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  const organization = useQuery({
    ...activeOrganizationQueryOptions(org, userId),
    enabled: !!userId,
  });
  const outside = !organization.isPending && !organization.data;
  const joined = useQuery({
    queryKey: KEYS.channelClaimJoin(org, claim ?? "", userId ?? null),
    queryFn: async () => {
      await acceptChannelClaim(org, claim ?? "");
      await queryClient.refetchQueries({
        queryKey: KEYS.activeOrganization(org),
      });
      return true;
    },
    enabled: !!userId && !!claim && outside,
    retry: false,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
  });

  if (session.isPending) return <CenteredSpinner />;
  if (!session.data) {
    return <Navigate to="/login" search={{ next }} replace />;
  }
  if (organization.isPending) return <CenteredSpinner />;
  const data = organization.data;
  if (!data) {
    if (claim && joined.isPending) return <CenteredSpinner />;
    return <LinkUnavailable notMember />;
  }

  return (
    <ProjectContextProvider
      org={{
        id: data.id,
        name: data.name,
        slug: data.slug,
        logo: data.logo ?? null,
      }}
      project={{
        id: data.id,
        organizationId: data.id,
        slug: "_org",
        name: data.name,
        ui: null,
      }}
    >
      {children}
    </ProjectContextProvider>
  );
}

/** The claim a bot added to the link, while it can still be spent. */
export function useChannelClaim(orgSlug: string, claimId: string | undefined) {
  const userId = authClient.useSession().data?.user.id ?? null;
  return useQuery({
    queryKey: KEYS.channelAccountClaim(orgSlug, claimId ?? "", userId),
    queryFn: async () =>
      (
        await callStudioTool(orgSlug, "CHANNEL_ACCOUNT_CLAIM_GET", {
          id: claimId ?? "",
        })
      ).claim,
    enabled: !!claimId,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/**
 * Link the claim's account to the person, as the connect-channel page does.
 * A claim that was used or expired meanwhile is no reason not to connect.
 */
export async function spendChannelClaim(
  orgSlug: string,
  claimId: string | undefined,
): Promise<void> {
  if (!claimId) return;
  try {
    await callStudioTool(orgSlug, "CHANNEL_ACCOUNT_CONNECT", { id: claimId });
  } catch (error) {
    if (error instanceof StudioToolError && error.status === 409) return;
    throw error;
  }
}

export function ChannelClaimNote({
  claim,
}: {
  claim: { channel: string; accountName: string } | null | undefined;
}) {
  const t = useT();
  if (!claim) return null;
  return (
    <p className="rounded-lg border border-border bg-card px-4 py-3 text-left text-sm text-muted-foreground">
      {t("common.connectLink.claimNote", {
        account: claim.accountName,
        channel: channelName(claim.channel),
      })}
    </p>
  );
}
