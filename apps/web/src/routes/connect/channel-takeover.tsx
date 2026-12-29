/**
 * A connect link whose claim hands over the org Studio made for a channel
 * account (a WhatsApp number). Opening it changes nothing: the page says
 * what accepting does, the person asks for a code, Studio sends it to the
 * account's direct chat, and only the right code typed here hands the org
 * over and links the account to the person.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { InputOtp } from "@decocms/ui/components/input-otp.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { AlertTriangle, MessageChatSquare } from "@untitledui/icons";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ConnectScreen } from "@/components/connect-screen";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { channelName } from "@/lib/channel-accounts";
import { KEYS } from "@/lib/query-keys";

const CODE_LENGTH = 6;

type ChannelTakeover =
  | { takeover: false }
  | {
      takeover: true;
      channel: string;
      /** Masked: a phone's country code and last four digits. */
      account: string;
      organization: { slug: string; name: string };
      /** Whether Studio can send a code to the account. */
      delivery: boolean;
      /** Someone used the org as the account: what they made is turned off. */
      cleared?: boolean;
      /** Why this person can't take it, if so. */
      refused?: string;
    };

class ClaimRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const claimPath = (claimId: string) =>
  `/api/_me/channel-claims/${encodeURIComponent(claimId)}`;

async function claimRequest<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: string })
    | null;
  if (!res.ok) {
    throw new ClaimRequestError(
      data?.error ?? `Request failed (${res.status})`,
      res.status,
    );
  }
  return data as T;
}

/**
 * What the link's claim does for the signed-in person. A claim that can't be
 * read (spent, expired, another org's) reads as one that hands nothing over.
 */
export function useChannelTakeover(org: string, claimId: string | undefined) {
  const userId = authClient.useSession().data?.user.id ?? null;
  return useQuery({
    queryKey: KEYS.channelClaimTakeover(org, claimId ?? "", userId),
    queryFn: async (): Promise<ChannelTakeover> => {
      try {
        return await claimRequest<ChannelTakeover>(
          `${claimPath(claimId ?? "")}?org=${encodeURIComponent(org)}`,
        );
      } catch (error) {
        if (error instanceof ClaimRequestError && error.status < 500) {
          return { takeover: false };
        }
        throw error;
      }
    },
    enabled: !!userId && !!claimId,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

export function ChannelTakeoverScreen({
  org,
  claimId,
  takeover,
  onBack,
  onDone,
}: {
  org: string;
  claimId: string;
  takeover: Extract<ChannelTakeover, { takeover: true }>;
  /** To the link's other ways in, for a person who can't take the org. */
  onBack?: () => void;
  /** The org is the person's now; `returnUrl` is the channels service's page. */
  onDone: (accepted: { returnUrl: string }) => Promise<void>;
}) {
  const t = useT();
  const email = authClient.useSession().data?.user.email ?? "";
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const channel = channelName(takeover.channel);
  const names = {
    account: takeover.account,
    channel,
    org: takeover.organization.name,
    email,
  };

  const accept = useMutation({
    mutationFn: async (value: string) => {
      await onDone(
        await claimRequest<{ returnUrl: string }>(
          `${claimPath(claimId)}/accept`,
          { org, code: value },
        ),
      );
    },
    onError: () => setCode(""),
  });
  const send = useMutation({
    mutationFn: () =>
      claimRequest<{ sent: true }>(`${claimPath(claimId)}/code`, { org }),
    onSuccess: () => {
      setSent(true);
      setCode("");
      accept.reset();
    },
  });

  const logo = (
    <div className="flex size-14 items-center justify-center rounded-2xl bg-primary/10 text-primary">
      <MessageChatSquare className="size-7" />
    </div>
  );
  const blocked =
    takeover.refused ??
    (takeover.delivery ? null : t("common.channelTakeover.noDelivery"));

  if (blocked) {
    return (
      <ConnectScreen
        problem="unavailable"
        logo={null}
        title={t("common.channelTakeover.title", names)}
        who={email}
        footer={blocked}
      >
        {onBack && (
          <Button variant="outline" onClick={onBack}>
            {t("common.goBack")}
          </Button>
        )}
      </ConnectScreen>
    );
  }

  const busy = send.isPending || accept.isPending || accept.isSuccess;
  const error = accept.error ?? send.error;

  return (
    <ConnectScreen
      logo={logo}
      title={t("common.channelTakeover.title", names)}
      who={email}
      footer={error?.message}
    >
      <ul className="flex flex-col gap-2 rounded-lg border border-border bg-card px-4 py-3 text-left text-sm text-muted-foreground">
        <li>{t("common.channelTakeover.actsAsYou", names)}</li>
        <li>{t("common.channelTakeover.becomeOwner", names)}</li>
        {takeover.cleared && (
          <li>{t("common.channelTakeover.cleared", names)}</li>
        )}
      </ul>
      <p className="flex items-start gap-2 text-left text-sm text-warning">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
        {t("common.channelTakeover.warning")}
      </p>
      {sent ? (
        <>
          <p className="text-left text-sm text-muted-foreground">
            {t("common.channelTakeover.codeSent", names)}
          </p>
          <InputOtp
            length={CODE_LENGTH}
            value={code}
            onChange={setCode}
            onComplete={(value: string) => accept.mutate(value)}
            disabled={busy}
            autoFocus
            aria-label={t("common.channelTakeover.codeLabel")}
            aria-invalid={!!accept.error}
          />
          <Button
            size="lg"
            disabled={busy || code.length !== CODE_LENGTH}
            onClick={() => accept.mutate(code)}
          >
            {accept.isPending || accept.isSuccess ? (
              <Spinner className="size-4" />
            ) : null}
            {t("common.channelTakeover.confirm")}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => send.mutate()}>
            {t("common.channelTakeover.resend")}
          </Button>
        </>
      ) : (
        <>
          <Button size="lg" disabled={busy} onClick={() => send.mutate()}>
            {send.isPending ? <Spinner className="size-4" /> : null}
            {t("common.channelTakeover.sendCode", names)}
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => (window.location.href = "/")}
          >
            {t("common.channelTakeover.notMine")}
          </Button>
        </>
      )}
    </ConnectScreen>
  );
}
