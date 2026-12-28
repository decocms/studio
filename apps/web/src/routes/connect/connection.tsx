/**
 * A bot sent this link so the person authorizes one connection of an org
 * (Webflow, Framer…): its name and logo, one button. The whole page goes to
 * the provider's consent screen, since in-app browsers block popups, and
 * comes back here (`?oauth_state=`) to store the token: "X connected".
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useSearch } from "@tanstack/react-router";
import { ConnectScreen } from "@/components/connect-screen";
import { IntegrationIcon } from "@/components/integration-icon";
import { useT } from "@/i18n/use-t.ts";
import {
  type ConnectionGrant,
  persistOAuthToken,
} from "@/lib/authenticate-and-persist-oauth";
import { authClient } from "@/lib/auth-client";
import {
  type AuthenticateMcpResult,
  authenticateMcp,
  completeMcpOAuthRedirect,
  isConnectionAuthenticated,
} from "@/lib/mcp-oauth";
import { KEYS } from "@/lib/query-keys";
import { callStudioTool } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import {
  CenteredSpinner,
  ChannelClaimNote,
  ConnectOrgGate,
  LinkUnavailable,
  provisionalAccount,
  SignedInAsNote,
  spendChannelClaim,
  useChannelClaim,
} from "./connect-link";

const ROUTE = "/connect-app/$org/$connectionId";

/** The link's own path, which login and the provider come back to. */
function linkPath(org: string, connectionId: string, claim?: string) {
  const path = `/connect-app/${encodeURIComponent(org)}/${encodeURIComponent(connectionId)}`;
  return claim ? `${path}?claim=${encodeURIComponent(claim)}` : path;
}

export default function ConnectConnectionRoute() {
  const { org, connectionId } = useParams({ from: ROUTE });
  const { claim } = useSearch({ from: ROUTE });
  return (
    <ConnectOrgGate
      org={org}
      claim={claim}
      next={linkPath(org, connectionId, claim)}
      connectionId={connectionId}
      onSignedIn={async () => {
        const { item } = await callStudioTool(
          org,
          "COLLECTION_CONNECTIONS_GET",
          { id: connectionId },
        );
        const scope = item?.configuration_scopes?.join(" ");
        const result = await authenticateMcp({
          connectionId,
          orgSlug: org,
          ...(scope ? { scope } : {}),
          windowMode: "redirect",
          returnTo: linkPath(org, connectionId),
        });
        return !!result.redirecting;
      }}
    >
      <ConnectConnection />
    </ConnectOrgGate>
  );
}

function ConnectConnection() {
  const t = useT();
  const queryClient = useQueryClient();
  const { org } = useProjectContext();
  const { connectionId } = useParams({ from: ROUTE });
  const { claim: claimId, oauth_state: oauthState } = useSearch({
    from: ROUTE,
  });
  const email = authClient.useSession().data?.user.email ?? null;
  const mcpUrl = new URL(
    `/api/${org.slug}/mcp/${connectionId}`,
    window.location.origin,
  ).href;

  const connection = useQuery({
    queryKey: KEYS.connectLinkConnection(org.slug, connectionId),
    queryFn: async () =>
      (
        await callStudioTool(org.slug, "COLLECTION_CONNECTIONS_GET", {
          id: connectionId,
        })
      ).item,
    retry: false,
  });
  const claim = useChannelClaim(org.slug, claimId);
  // The bot that created the connection gets it as the token is saved, when
  // this person could approve that; the line below says so. Asked for here
  // only when the token wasn't saved that way.
  const grant = useMutation({
    mutationFn: async (saved: ConnectionGrant | null) =>
      saved ??
      callStudioTool(org.slug, "PERMISSION_REQUEST_GRANT_CONNECTION", {
        connection_id: connectionId,
      }),
  });

  async function store(result: AuthenticateMcpResult) {
    if (result.error || !result.token) {
      throw new Error(result.error ?? t("common.connectLink.noToken"));
    }
    const saved = await persistOAuthToken({
      connectionId,
      orgSlug: org.slug,
      token: result.token,
      tokenInfo: result.tokenInfo,
      persistFallback: async (token) => {
        await callStudioTool(org.slug, "COLLECTION_CONNECTIONS_UPDATE", {
          id: connectionId,
          data: { connection_token: token },
        });
      },
    });
    await queryClient.invalidateQueries({
      queryKey: KEYS.isMCPAuthenticated(mcpUrl, null),
    });
    grant.mutate(saved);
  }

  // Back from the provider: the code waits in this browser for one exchange,
  // so the result is kept for the page's life rather than fetched again.
  const finished = useQuery({
    queryKey: KEYS.connectLinkOAuth(oauthState ?? ""),
    queryFn: async () => {
      await store(
        await completeMcpOAuthRedirect({
          state: oauthState ?? "",
          connectionId,
          orgSlug: org.slug,
        }),
      );
      return true;
    },
    enabled: !!oauthState,
    retry: false,
    staleTime: Infinity,
    gcTime: Infinity,
  });

  const status = useQuery({
    queryKey: KEYS.isMCPAuthenticated(mcpUrl, null),
    queryFn: () =>
      isConnectionAuthenticated({ url: mcpUrl, token: null, orgId: org.id }),
    enabled: !oauthState || !finished.isPending,
    retry: false,
  });

  const connect = useMutation({
    mutationFn: async () => {
      await spendChannelClaim(org.slug, claimId);
      const scope = connection.data?.configuration_scopes?.join(" ");
      const result = await authenticateMcp({
        connectionId,
        orgSlug: org.slug,
        ...(scope ? { scope } : {}),
        windowMode: "redirect",
        returnTo: linkPath(org.slug, connectionId),
      });
      if (result.redirecting) return "leaving";
      await store(result);
      return "connected";
    },
  });

  // Connected before this visit, through OAuth: nothing is saved, so an
  // owner or admin continues with it by hand, which tells the bot that
  // created it and grants it, as a new token would have.
  const alreadyConnected =
    !finished.isSuccess &&
    connect.data !== "connected" &&
    status.data?.isAuthenticated === true &&
    status.data.hasOAuthToken;
  const grantee = useQuery({
    queryKey: KEYS.connectLinkGrantee(org.slug, connectionId),
    queryFn: async () =>
      (
        await callStudioTool(
          org.slug,
          "PERMISSION_REQUEST_CONNECTION_GRANTEE",
          {
            connection_id: connectionId,
          },
        )
      ).grantee,
    enabled: alreadyConnected,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const proceed = useMutation({
    mutationFn: async () => {
      const granted = await callStudioTool(
        org.slug,
        "PERMISSION_REQUEST_GRANT_CONNECTION",
        { connection_id: connectionId },
      );
      await callStudioTool(org.slug, "PERMISSION_REQUEST_ANNOUNCE_CONNECTION", {
        connection_id: connectionId,
      });
      return granted;
    },
  });

  if (connection.isPending) return <CenteredSpinner />;
  if (connection.isError || !connection.data) {
    return <LinkUnavailable notMember={false} />;
  }

  const { title: name, icon, slug } = connection.data;
  const who = [provisionalAccount(email) ?? email, org.name]
    .filter(Boolean)
    .join(" · ");
  const logo = <IntegrationIcon icon={icon} name={name} size="xl" />;

  const leaving = connect.isPending || connect.data === "leaving";
  if (
    finished.isSuccess ||
    connect.data === "connected" ||
    status.data?.isAuthenticated
  ) {
    const granted = grant.data ?? proceed.data;
    // A bot's link, already connected: continue with this account, or
    // connect another (saved, and told, as any new token is).
    const choosing = alreadyConnected && !proceed.isSuccess;
    // A lookup that failed still offers the choice: the server decides.
    const offered = !!grantee.data || grantee.isError;
    const asking = choosing && (grantee.isPending || offered);
    const busy = leaving || proceed.isPending;
    const failed =
      busy || proceed.isSuccess
        ? null
        : (connect.error ?? finished.error ?? proceed.error ?? grantee.error);
    return (
      <ConnectScreen
        connected
        logo={logo}
        title={t("common.connectLink.connected", { name })}
        who={who}
        footer={
          failed
            ? t("common.connectLink.failed", { error: failed.message })
            : asking
              ? undefined
              : granted?.granted && granted.grantee?.name
                ? t("common.connectLink.connectedGranted", {
                    bot: granted.grantee.name,
                    name,
                  })
                : t("common.connectLink.connectedNote")
        }
      >
        {choosing && offered && (
          <>
            <Button size="lg" disabled={busy} onClick={() => proceed.mutate()}>
              {proceed.isPending && <Spinner className="size-4" />}
              {t("common.connectLink.continueWithAccount")}
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => connect.mutate()}
            >
              {leaving && <Spinner className="size-4" />}
              {t("common.connectLink.connectAnother")}
            </Button>
          </>
        )}
      </ConnectScreen>
    );
  }

  const finishing = !!oauthState && finished.isPending;
  if (finishing || (status.isPending && !leaving)) {
    return (
      <ConnectScreen
        logo={logo}
        title={t("common.connectLink.title", { name })}
        who={who}
      >
        <Button size="lg" disabled>
          <Spinner className="size-4" />
          {finishing ? t("common.connectLink.finishing") : t("common.loading")}
        </Button>
      </ConnectScreen>
    );
  }

  // The server answers without asking for OAuth: nothing to authorize here.
  if (status.data && !status.data.supportsOAuth && !status.data.isServerError) {
    return (
      <ConnectScreen
        problem="failed"
        logo={logo}
        title={t("common.connectLink.notOAuthTitle", { name })}
        who={who}
        footer={t("common.connectLink.notOAuth")}
      >
        <Button size="lg" variant="outline" asChild>
          <a href={`/${org.slug}/settings/connections/${slug ?? connectionId}`}>
            {t("common.connectLink.openInStudio")}
          </a>
        </Button>
      </ConnectScreen>
    );
  }

  const error = connect.error ?? finished.error;
  return (
    <ConnectScreen
      problem={error && !leaving ? "failed" : undefined}
      logo={logo}
      title={t("common.connectLink.title", { name })}
      who={who}
      footer={
        error && !leaving
          ? t("common.connectLink.failed", { error: error.message })
          : undefined
      }
    >
      {!leaving && <SignedInAsNote email={email} />}
      {!leaving && <ChannelClaimNote claim={claim.data} />}
      <Button size="lg" disabled={leaving} onClick={() => connect.mutate()}>
        {leaving ? (
          <>
            <Spinner className="size-4" />
            {t("common.connectLink.opening", { name })}
          </>
        ) : error ? (
          t("common.connectLink.tryAgain")
        ) : (
          t("common.connectLink.connect", { name })
        )}
      </Button>
    </ConnectScreen>
  );
}
