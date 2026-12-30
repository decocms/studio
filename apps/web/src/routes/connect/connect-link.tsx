/**
 * What the connect links and a permission request's link share: the org the
 * link names (the visitor must be a member), and an optional channel claim
 * (`?claim=`) that links the bot's account (a WhatsApp number) to the
 * person. A claim for an org Studio made
 * for that account signs the browser in as the account's own user, with one
 * tap (`ClaimSignInScreen`), or hands that org to a person with a Studio
 * account of their own, signing in first if they need to, once they confirm
 * with a code sent to the account (`ChannelTakeoverScreen`). Otherwise the
 * standard login comes first, unless the claim is spent: then the link says
 * so, with login second.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useSearch } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useState } from "react";
import { ConnectScreen } from "@/components/connect-screen";
import { IntegrationIcon } from "@/components/integration-icon";
import { useT } from "@/i18n/use-t.ts";
import { activeOrganizationQueryOptions } from "@/lib/active-organization";
import { authClient } from "@/lib/auth-client";
import { channelName } from "@/lib/channel-accounts";
import { KEYS } from "@/lib/query-keys";
import { clearPersistedQueryCache } from "@/lib/query-persist";
import { callStudioTool, StudioToolError } from "@/lib/studio-tools";
import { ProjectContextProvider } from "@/sdk";
import { ChannelTakeoverScreen, useChannelTakeover } from "./channel-takeover";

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

export function LinkUnavailable({
  notMember,
  expired = false,
  signInNext,
}: {
  notMember: boolean;
  /** The link's claim was used or expired: ask for a new link in the chat. */
  expired?: boolean;
  /** Signed out: members of the org may still sign in and come back here. */
  signInNext?: string;
}) {
  const t = useT();
  return (
    <ConnectScreen
      problem="unavailable"
      logo={null}
      title={t("common.connectLink.unavailableTitle")}
      footer={t(
        expired
          ? signInNext
            ? "common.connectLink.expiredSignedOut"
            : "common.connectLink.expired"
          : notMember
            ? "common.connectLink.notMember"
            : "common.connectLink.unavailable",
      )}
    >
      {signInNext && (
        <Button variant="outline" asChild>
          <Link to="/login" search={{ next: signInNext }}>
            {t("common.connectLink.signInInstead")}
          </Link>
        </Button>
      )}
    </ConnectScreen>
  );
}

type ClaimSignIn =
  /** `spent`: the claim was used or expired (or replaced by a newer link). */
  | { signIn: false; spent?: boolean }
  | {
      signIn: true;
      channel: string;
      /** Masked: a phone's country code and last four digits. */
      account: string;
      organization: { slug: string; name: string };
      /** The connection the link is for, when it is a connect-app link. */
      connection: { title: string; icon: string | null } | null;
    };

/**
 * Whether the link's claim signs in as the account's own user. Reading it
 * spends nothing; a claim that can't be read signs nobody in.
 */
function useClaimSignIn(
  org: string,
  claim: string | undefined,
  connectionId: string | undefined,
) {
  const userId = authClient.useSession().data?.user.id ?? null;
  return useQuery({
    queryKey: KEYS.channelClaimSignIn(org, claim ?? "", userId),
    queryFn: async (): Promise<ClaimSignIn> => {
      const query = new URLSearchParams({ org });
      if (connectionId) query.set("connection", connectionId);
      const res = await fetch(
        `/api/_me/channel-claims/${encodeURIComponent(claim ?? "")}/sign-in?${query}`,
      );
      if (res.status === 409) return { signIn: false, spent: true };
      return res.ok ? ((await res.json()) as ClaimSignIn) : { signIn: false };
    },
    enabled: !!claim,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

/** What the link connects, as its page shows it. */
export interface LinkApp {
  name: string;
  logo: ReactNode;
}

/**
 * The link's button: spend the claim and sign in as the account's own
 * user, replacing any session. A browser with no session goes on to
 * `onSignedIn` (the connection's OAuth); one that had a session lands on
 * the link's page again, without the spent claim, so the person sees who
 * they are now before connecting anything. A person signed in can link the
 * account to themselves instead, with a code (`onLinkToMe`); one signed out
 * goes through the login first and comes back to that code (`onSignInOwn`).
 */
function ClaimSignInScreen({
  org,
  claim,
  info,
  app,
  next,
  onSignedIn,
  onLinkToMe,
  onSignInOwn,
}: {
  org: string;
  claim: string;
  info: Extract<ClaimSignIn, { signIn: true }>;
  app: LinkApp | undefined;
  next: string;
  onSignedIn?: () => Promise<boolean>;
  onLinkToMe?: () => void;
  onSignInOwn: () => void;
}) {
  const t = useT();
  const email = authClient.useSession().data?.user.email;
  // Signed out, or in as another number: no account of their own here yet.
  const hasOwnAccount = !!email && !provisionalAccount(email);
  const name = info.connection?.title ?? app?.name;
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
      if (!(!email && (await onSignedIn?.().catch(() => false)))) {
        const url = new URL(next, window.location.origin);
        url.searchParams.delete("claim");
        window.location.replace(url.pathname + url.search);
      }
      // The page is leaving: stay pending, so the spent link can't be
      // tapped again.
      await new Promise(() => {});
    },
  });
  return (
    <ConnectScreen
      problem={signIn.error ? "failed" : undefined}
      logo={
        info.connection ? (
          <IntegrationIcon
            icon={info.connection.icon}
            name={info.connection.title}
            size="xl"
          />
        ) : (
          (app?.logo ?? null)
        )
      }
      title={
        name
          ? t("common.connectLink.title", { name })
          : t("common.connectLink.signInTitle", { account: info.account })
      }
      who={`${info.account} · ${info.organization.name}`}
      footer={
        signIn.error
          ? t("common.connectLink.failed", { error: signIn.error.message })
          : email
            ? t("common.connectLink.signInReplaces", {
                email: provisionalAccount(email) ?? email,
              })
            : t("common.connectLink.signInOwnNote", {
                channel: channelName(info.channel),
              })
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
        {t("common.connectLink.signInTitle", { account: info.account })}
      </Button>
      {hasOwnAccount && onLinkToMe && (
        <Button
          size="lg"
          variant="outline"
          disabled={signIn.isPending}
          onClick={onLinkToMe}
        >
          {t("common.connectLink.linkToMe", { email })}
        </Button>
      )}
      {!hasOwnAccount && (
        <Button
          size="lg"
          variant="outline"
          disabled={signIn.isPending}
          onClick={onSignInOwn}
        >
          {t("common.connectLink.signInOwn")}
        </Button>
      )}
    </ConnectScreen>
  );
}

/**
 * Goes on with a Studio account of one's own, for a page that acts as a
 * number's user (`SignedInAsNote`); null when the link can't lead to one.
 */
const SignInOwnContext = createContext<(() => void) | null>(null);

/** The link, claim and all, as the login returns to it: `takeover` opens the
 *  code screen. */
function withCodeScreen(next: string): string {
  const link = new URL(next, window.location.origin);
  link.searchParams.set("takeover", "true");
  return link.pathname + link.search;
}

/**
 * A claim that signs in as the account's own user offers that first, signed
 * in or not; a person may take the org with a code instead
 * (`ChannelTakeoverScreen`), which opens by itself when they come back from
 * the login they chose for it (`?takeover=true`). Otherwise, signed out: the
 * standard login, which comes back to `next` (behind a "link expired" screen
 * when the claim is spent). Then the org, which needs membership.
 */
export function ConnectOrgGate({
  org,
  claim,
  next,
  app,
  connectionId,
  onSignedIn,
  children,
}: {
  org: string;
  /** The link's `?claim=`, which may sign in as the account's user. */
  claim: string | undefined;
  /** This link, as login should return to it. */
  next: string;
  /** What the link connects, when it isn't a connection (`connectionId`). */
  app?: LinkApp;
  /** The connection a connect-app link is for. */
  connectionId?: string;
  /** After signing in with the claim, from no session; true when leaving. */
  onSignedIn?: () => Promise<boolean>;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  const organization = useQuery({
    ...activeOrganizationQueryOptions(org, userId),
    enabled: !!userId,
  });
  const claimSignIn = useClaimSignIn(org, claim, connectionId);
  const takeover = useChannelTakeover(org, claim);
  const search = useSearch({ strict: false }) as { takeover?: boolean };
  const [linkToMe, setLinkToMe] = useState(search.takeover === true);
  const [signingInOwn, setSigningInOwn] = useState(false);
  const signInOwn = async () => {
    setSigningInOwn(true);
    if (!session.data) return;
    // In as a number's user: out first, since the login sends anyone who is
    // signed in straight back. Unless the claim was spent since the page
    // opened: it can't lead to another account anymore.
    const { data: current } = await claimSignIn.refetch();
    if (current?.signIn === false && current.spent) {
      return setSigningInOwn(false);
    }
    clearPersistedQueryCache();
    const { error } = await authClient
      .signOut()
      .catch((error: unknown) => ({ error }));
    if (error) return setSigningInOwn(false);
    // The org is kept as that user sees it.
    queryClient.removeQueries({ queryKey: KEYS.activeOrganization(org) });
  };

  if (signingInOwn) {
    // Not a link to press: session replay records the addresses in a page,
    // and this one holds the claim, which signs in by itself.
    return session.isPending || session.data ? (
      <CenteredSpinner />
    ) : (
      <Navigate to="/login" search={{ next: withCodeScreen(next) }} />
    );
  }
  if (
    session.isPending ||
    (claim && (claimSignIn.isPending || takeover.isLoading))
  ) {
    return <CenteredSpinner />;
  }
  // The link can't sign in (another channel, say): the code takeover, as
  // before links could sign in.
  const takeoverOnly = claim && !claimSignIn.data?.signIn;
  if (claim && (linkToMe || takeoverOnly) && takeover.data?.takeover) {
    return (
      <ChannelTakeoverScreen
        org={org}
        claimId={claim}
        takeover={takeover.data}
        onBack={takeoverOnly ? undefined : () => setLinkToMe(false)}
        onDone={async () => {
          await queryClient.refetchQueries({
            queryKey: KEYS.activeOrganization(org),
          });
          queryClient.setQueryData(
            KEYS.channelClaimTakeover(org, claim, userId ?? null),
            { takeover: false },
          );
          queryClient.setQueryData(
            KEYS.channelClaimSignIn(org, claim, userId ?? null),
            { signIn: false },
          );
          setLinkToMe(false);
        }}
      />
    );
  }
  if (claim && claimSignIn.data?.signIn) {
    const canTakeOver = takeover.data?.takeover && !takeover.data.refused;
    return (
      <ClaimSignInScreen
        org={org}
        claim={claim}
        info={claimSignIn.data}
        app={app}
        next={next}
        onSignedIn={onSignedIn}
        onLinkToMe={canTakeOver ? () => setLinkToMe(true) : undefined}
        onSignInOwn={signInOwn}
      />
    );
  }
  if (!session.data) {
    // Whoever a bot sent a claim to may have no login of their own (the
    // org Studio made for a number): a login wall would only lead them into
    // some other account. Members can still sign in from there.
    if (claimSignIn.data?.signIn === false && claimSignIn.data.spent) {
      return <LinkUnavailable notMember={false} expired signInNext={next} />;
    }
    return <Navigate to="/login" search={{ next }} replace />;
  }
  if (organization.isPending) return <CenteredSpinner />;
  const data = organization.data;
  if (!data) {
    // Someone who came from the bot's link, too late for it: not a
    // membership problem, a new link fixes it.
    const expired =
      !!claim && claimSignIn.data?.signIn === false && !!claimSignIn.data.spent;
    return <LinkUnavailable notMember={!expired} expired={expired} />;
  }
  // Already in as the number, by an earlier link: this one's claim, while
  // nobody spent it, can still give the org to an account of their own.
  const claimIsLive =
    claimSignIn.data?.signIn === false && !claimSignIn.data.spent;

  return (
    <SignInOwnContext value={claimIsLive ? signInOwn : null}>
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
    </SignInOwnContext>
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

/**
 * The account a channel account's provisional user stands for, masked as
 * the link's page shows it ("+55 ••• 1234"), or null for anyone else.
 */
export function provisionalAccount(email: string | null): string | null {
  const id = email?.match(/^[a-z0-9_-]+\.(.+)@channels\.deco\.bot$/i)?.[1];
  if (!id) return null;
  if (/^\d{8,}$/.test(id)) return `+${id.slice(0, 2)} ••• ${id.slice(-4)}`;
  return id.length <= 4 ? "•••" : `${id.slice(0, 2)}•••${id.slice(-2)}`;
}

/**
 * Who the page acts as: a provisional user by its account, not its address,
 * with the way to an account of the person's own, when the link has one.
 */
export function SignedInAsNote({ email }: { email: string | null }) {
  const t = useT();
  const signInOwn = useContext(SignInOwnContext);
  const account = provisionalAccount(email);
  if (!account) return null;
  return (
    <div className="flex flex-col items-center gap-1 pb-2 text-sm text-muted-foreground">
      <p>{t("common.connectLink.signedInAs", { account })}</p>
      {signInOwn && (
        <Button
          size="sm"
          variant="link"
          className="underline underline-offset-4"
          onClick={signInOwn}
        >
          {t("common.connectLink.signInOwn")}
        </Button>
      )}
    </div>
  );
}

/** What the claim adds, except to a number's own user, who has it already. */
export function ChannelClaimNote({
  claim,
}: {
  claim: { channel: string; accountName: string } | null | undefined;
}) {
  const t = useT();
  const email = authClient.useSession().data?.user.email ?? null;
  if (!claim || provisionalAccount(email)) return null;
  return (
    <p className="rounded-lg border border-border bg-card px-4 py-3 text-left text-sm text-muted-foreground">
      {t("common.connectLink.claimNote", {
        account: claim.accountName,
        channel: channelName(claim.channel),
      })}
    </p>
  );
}
