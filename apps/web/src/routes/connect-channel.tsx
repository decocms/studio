/**
 * A bot in an outside channel (WhatsApp, Slack, Discord…) sent the person this
 * link so it can talk to Studio as them. Signed out: "Conectando WhatsApp,
 * para •••• 1234" and one way on, sign in. Signed in: the same screen names
 * the account and the org, and Connect; then they go back to the channel,
 * where their message gets answered. Nothing is connected by opening the page.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { AlertTriangle, LinkBroken01 } from "@untitledui/icons";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { toast } from "sonner";
import { z } from "zod";
import { AccessScreenLayout } from "@/components/access-screen-layout";
import { ConnectScreen } from "@/components/connect-screen";
import { useT } from "@/i18n/use-t.ts";
import { authClient, useActiveOrganizations } from "@/lib/auth-client";
import { channelLogo, channelName } from "@/lib/channel-accounts";
import { KEYS } from "@/lib/query-keys";
import { callStudioTool, StudioToolError } from "@/lib/studio-tools";

/** Back to the channels service: the server only accepts its own origin; never a script URL here. */
function goBack(url: string) {
  const target = URL.canParse(url) ? new URL(url) : null;
  if (target?.protocol === "https:" || target?.protocol === "http:") {
    window.location.href = target.href;
  }
}

const ClaimPreviewSchema = z.object({
  channel: z.string(),
  account: z.string().nullable(),
});

/** What the link shows anyone holding it; null once it was used or expired. */
async function fetchClaimPreview(claimId: string) {
  const res = await fetch(
    `/api/_channel-claims/${encodeURIComponent(claimId)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Claim preview failed (${res.status})`);
  return ClaimPreviewSchema.parse(await res.json());
}

function CenteredSpinner() {
  const t = useT();
  return (
    <div className="flex min-h-dvh w-full items-center justify-center">
      <Spinner
        className="size-5 text-muted-foreground"
        label={t("common.loading")}
      />
    </div>
  );
}

function Unavailable({ notMember }: { notMember: boolean }) {
  const t = useT();
  return (
    <AccessScreenLayout>
      <div className="rounded-full bg-muted p-3">
        <LinkBroken01 className="h-6 w-6 text-muted-foreground" />
      </div>
      <div className="space-y-2">
        <h3 className="text-lg font-medium">
          {t("common.connectChannelScreen.invalidTitle")}
        </h3>
        <p className="text-sm text-muted-foreground">
          {notMember
            ? t("common.connectChannelScreen.notMemberDescription")
            : t("common.connectChannelScreen.invalidDescription")}
        </p>
      </div>
      <Button variant="outline" onClick={() => (window.location.href = "/")}>
        {t("common.connectChannelScreen.goHome")}
      </Button>
    </AccessScreenLayout>
  );
}

export default function ConnectChannelRoute() {
  const t = useT();
  const navigate = useNavigate();
  const { org, claimId } = useParams({
    from: "/connect-channel/$org/$claimId",
  });
  const session = authClient.useSession();
  const user = session.data?.user ?? null;
  const orgs = useActiveOrganizations();

  const claim = useQuery({
    queryKey: KEYS.channelAccountClaim(org, claimId, user?.id ?? null),
    queryFn: () =>
      callStudioTool(org, "CHANNEL_ACCOUNT_CLAIM_GET", { id: claimId }),
    enabled: !!user,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const preview = useQuery({
    queryKey: KEYS.channelAccountClaimPreview(claimId),
    queryFn: () => fetchClaimPreview(claimId),
    enabled: !session.isPending && !user,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const connect = useMutation({
    mutationFn: () =>
      callStudioTool(org, "CHANNEL_ACCOUNT_CONNECT", { id: claimId }),
    onSuccess: (data) => goBack(data.returnUrl),
    onError: (error) => toast.error(error.message),
  });

  if (session.isPending) return <CenteredSpinner />;

  if (!user) {
    if (preview.isPending) return <CenteredSpinner />;
    if (!preview.isError && !preview.data) {
      return <Unavailable notMember={false} />;
    }
    // A failed preview still lets them sign in: the signed-in page reads the claim.
    const shown = preview.data ?? null;
    return (
      <ConnectScreen
        stage="connecting"
        logo={shown ? channelLogo(shown.channel) : null}
        name={
          shown
            ? channelName(shown.channel)
            : t("common.connectChannelScreen.anyChannel")
        }
        who={shown?.account ?? null}
        org={null}
        footer={t("common.connectChannelScreen.personalLink")}
      >
        <Button
          onClick={() =>
            navigate({
              to: "/login",
              search: { next: `/connect-channel/${org}/${claimId}` },
            })
          }
        >
          {t("common.connectChannelScreen.continue")}
        </Button>
      </ConnectScreen>
    );
  }

  if (claim.isPending || connect.isSuccess) return <CenteredSpinner />;

  if (claim.isError) {
    // Not a member is an answer; anything else may pass on a second try.
    if (claim.error instanceof StudioToolError && claim.error.status === 403) {
      return <Unavailable notMember />;
    }
    return (
      <AccessScreenLayout>
        <div className="rounded-full bg-muted p-3">
          <AlertTriangle className="h-6 w-6 text-muted-foreground" />
        </div>
        <p className="text-sm text-muted-foreground">
          {t("common.connectChannelScreen.loadError")}
        </p>
        <Button variant="outline" onClick={() => claim.refetch()}>
          {t("common.connectChannelScreen.retry")}
        </Button>
      </AccessScreenLayout>
    );
  }
  if (!claim.data.claim) return <Unavailable notMember={false} />;

  const { channel, accountName } = claim.data.claim;
  const orgName =
    orgs.data?.find((o: { slug: string; name: string }) => o.slug === org)
      ?.name ?? org;

  return (
    <ConnectScreen
      stage="connecting"
      logo={channelLogo(channel)}
      name={channelName(channel)}
      who={accountName}
      org={orgName}
      footer={t("common.connectChannelScreen.signedInAs", {
        email: user.email,
      })}
    >
      <Button onClick={() => connect.mutate()} disabled={connect.isPending}>
        {connect.isPending
          ? t("common.connectChannelScreen.connecting")
          : t("common.connectChannelScreen.connectButton")}
      </Button>
      <Button
        variant="ghost"
        disabled={connect.isPending}
        onClick={() => (window.location.href = "/")}
      >
        {t("common.connectChannelScreen.notMine")}
      </Button>
    </ConnectScreen>
  );
}
