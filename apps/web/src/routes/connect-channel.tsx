/**
 * A bot in an outside channel (WhatsApp, Slack, Discord…) sent the person this
 * link so it can talk to Studio as them. Signed out, they see which channel
 * and which account (masked) the link is for, and one way on: sign in. Signed
 * in, they check the account it names and click Connect; then they go back to
 * the channel, where their message gets answered. Nothing is connected by
 * opening the page.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { AlertTriangle, LinkBroken01 } from "@untitledui/icons";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { toast } from "sonner";
import { z } from "zod";
import { AccessScreenLayout } from "@/components/access-screen-layout";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { channelName } from "@/lib/channel-accounts";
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

function DecoMark() {
  return (
    <>
      <img
        src="/logos/deco logo.svg"
        alt="deco"
        className="size-12 dark:hidden"
      />
      <img
        src="/logos/deco logo negative.svg"
        alt="deco"
        className="hidden size-12 dark:block"
      />
    </>
  );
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
      <AccessScreenLayout>
        <DecoMark />
        <h1 className="font-display text-2xl">
          {shown
            ? t("common.connectChannelScreen.signInTitle", {
                channel: channelName(shown.channel),
              })
            : t("common.connectChannelScreen.signInTitleAnyChannel")}
        </h1>
        {shown?.account && (
          <p className="text-sm text-muted-foreground tnum">
            {t("common.connectChannelScreen.signInFor", {
              account: shown.account,
            })}
          </p>
        )}
        <Button
          className="mt-2 w-full"
          onClick={() =>
            navigate({
              to: "/login",
              search: { next: `/connect-channel/${org}/${claimId}` },
            })
          }
        >
          {t("common.connectChannelScreen.signInButton")}
        </Button>
        <p className="text-meta">
          {t("common.connectChannelScreen.personalLink")}
        </p>
      </AccessScreenLayout>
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

  const { channel, accountName, accountWhere } = claim.data.claim;
  const name = channelName(channel);

  return (
    <AccessScreenLayout>
      <DecoMark />
      <h1 className="font-display text-2xl">
        {t("common.connectChannelScreen.title", { channel: name })}
      </h1>
      <div className="surface w-full px-4 py-3 text-left">
        <p className="text-sm font-medium text-foreground">{accountName}</p>
        <p className="text-meta">
          {accountWhere ? `${name} · ${accountWhere}` : name}
        </p>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("common.connectChannelScreen.description", {
          channel: name,
          email: user.email,
        })}
      </p>
      <p className="flex items-center gap-1.5 text-xs text-warning">
        <AlertTriangle className="size-3.5 shrink-0" />
        {t("common.connectChannelScreen.warning")}
      </p>
      <div className="flex w-full flex-col gap-2">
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
      </div>
    </AccessScreenLayout>
  );
}
