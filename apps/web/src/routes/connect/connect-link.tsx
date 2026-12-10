/**
 * What both connect links share: the org the link names (the visitor must be
 * a member), and an optional channel claim (`?claim=`) that links the bot's
 * account (a WhatsApp number) to the person. A claim for an org Studio made
 * for that account signs the browser in as the account's own user, with one
 * tap (`ClaimSignInScreen`). Otherwise the standard login comes first.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useMutation, useQuery } from "@tanstack/react-query";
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

type ClaimSignIn =
  | { signIn: false }
  | {
      signIn: true;
      channel: string;
      /** Masked: a phone's country code and last four digits. */
      account: string;
      organization: { slug: string; name: string };
    };

/**
 * Whether the link's claim signs in as the account's own user. Reading it
 * spends nothing; a claim that can't be read signs nobody in.
 */
function useClaimSignIn(org: string, claim: string | undefined) {
  const userId = authClient.useSession().data?.user.id ?? null;
  return useQuery({
    queryKey: KEYS.channelClaimSignIn(org, claim ?? "", userId),
    queryFn: async (): Promise<ClaimSignIn> => {
      const res = await fetch(
        `/api/_me/channel-claims/${encodeURIComponent(claim ?? "")}/sign-in?org=${encodeURIComponent(org)}`,
      );
      return res.ok ? ((await res.json()) as ClaimSignIn) : { signIn: false };
    },
    enabled: !!claim,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

/**
 * The link's one button: spend the claim and sign in as the account's own
 * user, replacing any session. Then `onSignedIn` (the connection's OAuth),
 * or the link again without its spent claim.
 */
function ClaimSignInScreen({
  org,
  claim,
  info,
  next,
  onSignedIn,
}: {
  org: string;
  claim: string;
  info: Extract<ClaimSignIn, { signIn: true }>;
  next: string;
  onSignedIn?: () => Promise<boolean>;
}) {
  const t = useT();
  const email = authClient.useSession().data?.user.email;
  const signIn = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/auth/channel-claim/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ org, claim }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          message?: string;
        } | null;
        throw new Error(data?.message ?? `Request failed (${res.status})`);
      }
      if (await onSignedIn?.().catch(() => false)) return;
      const url = new URL(next, window.location.origin);
      url.searchParams.delete("claim");
      window.location.replace(url.pathname + url.search);
      // The page is leaving: stay pending.
      await new Promise(() => {});
    },
  });
  return (
    <ConnectScreen
      problem={signIn.error ? "failed" : undefined}
      logo={null}
      title={t("common.connectLink.signInTitle", { account: info.account })}
      who={info.organization.name}
      footer={
        signIn.error
          ? t("common.connectLink.failed", { error: signIn.error.message })
          : email
            ? t("common.connectLink.signInReplaces", { email })
            : undefined
      }
    >
      <p className="text-sm text-muted-foreground">
        {t("common.connectLink.signInNote", {
          account: info.account,
          channel: channelName(info.channel),
        })}
      </p>
      <Button
        size="lg"
        disabled={signIn.isPending}
        onClick={() => signIn.mutate()}
      >
        {signIn.isPending && <Spinner className="size-4" />}
        {t("common.connectLink.continue")}
      </Button>
    </ConnectScreen>
  );
}

/**
 * A claim that signs in as the account's own user offers that first, signed
 * in or not. Otherwise, signed out: the standard login, which comes back to
 * `next`. Then the org, which needs membership.
 */
export function ConnectOrgGate({
  org,
  claim,
  next,
  onSignedIn,
  children,
}: {
  org: string;
  /** The link's `?claim=`, which may sign in as the account's user. */
  claim: string | undefined;
  /** This link, as login should return to it. */
  next: string;
  /** After signing in with the claim; true when the page is leaving. */
  onSignedIn?: () => Promise<boolean>;
  children: ReactNode;
}) {
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  const organization = useQuery({
    ...activeOrganizationQueryOptions(org, userId),
    enabled: !!userId,
  });
  const claimSignIn = useClaimSignIn(org, claim);

  if (session.isPending || (claim && claimSignIn.isPending)) {
    return <CenteredSpinner />;
  }
  if (claim && claimSignIn.data?.signIn) {
    return (
      <ClaimSignInScreen
        org={org}
        claim={claim}
        info={claimSignIn.data}
        next={next}
        onSignedIn={onSignedIn}
      />
    );
  }
  if (!session.data) {
    return <Navigate to="/login" search={{ next }} replace />;
  }
  if (organization.isPending) return <CenteredSpinner />;
  const data = organization.data;
  if (!data) return <LinkUnavailable notMember />;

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
