/**
 * A bot sent this link so the person connects their self-hosted WordPress
 * site to an org: they type the site's address, approve Dex on WordPress's
 * own authorize-application screen, and WordPress sends the browser to the
 * API's callback, which comes back here with the result (`?wp=`).
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { ConnectScreen } from "@/components/connect-screen";
import { IntegrationIcon } from "@/components/integration-icon";
import type { TranslationKey } from "@/i18n/en/index.ts";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { KEYS } from "@/lib/query-keys";
import { useProjectContext } from "@/sdk";
import {
  CenteredSpinner,
  ChannelClaimNote,
  ConnectOrgGate,
  provisionalAccount,
  SignedInAsNote,
  spendChannelClaim,
  useChannelClaim,
} from "./connect-link";

const ROUTE = "/connect-wp/$org";
const NAME = "WordPress";
const ICON = "https://s.w.org/style/images/about/WordPress-logotype-wmark.png";

/** What the API answers for a failed start or a finished callback. */
const MESSAGES: Record<string, TranslationKey> = {
  invalid_url: "common.connectWp.error.invalid_url",
  not_https: "common.connectWp.error.not_https",
  unreachable: "common.connectWp.error.unreachable",
  not_wordpress: "common.connectWp.error.not_wordpress",
  rest_blocked: "common.connectWp.error.rest_blocked",
  no_app_passwords: "common.connectWp.error.no_app_passwords",
  rejected: "common.connectWp.error.rejected",
  expired: "common.connectWp.error.expired",
  site_mismatch: "common.connectWp.error.site_mismatch",
  forbidden: "common.connectWp.error.forbidden",
  unavailable: "common.connectWp.error.unavailable",
  failed: "common.connectWp.error.failed",
};

function messageOf(code: string): TranslationKey {
  return MESSAGES[code] ?? "common.connectWp.error.failed";
}

class StartError extends Error {}

/** The link's own path, which login comes back to. */
function linkPath(org: string, claim?: string) {
  const path = `/connect-wp/${encodeURIComponent(org)}`;
  return claim ? `${path}?claim=${encodeURIComponent(claim)}` : path;
}

function Logo() {
  return <IntegrationIcon icon={ICON} name={NAME} size="xl" />;
}

export default function ConnectWordpressRoute() {
  const { org } = useParams({ from: ROUTE });
  const { claim } = useSearch({ from: ROUTE });
  return (
    <ConnectOrgGate
      org={org}
      claim={claim}
      next={linkPath(org, claim)}
      app={{ name: NAME, logo: <Logo /> }}
    >
      <ConnectWordpress />
    </ConnectOrgGate>
  );
}

function ConnectWordpress() {
  const t = useT();
  const navigate = useNavigate();
  const { org } = useProjectContext();
  const { claim: claimId, wp: result } = useSearch({ from: ROUTE });
  const email = authClient.useSession().data?.user.email ?? null;
  const claim = useChannelClaim(org.slug, claimId);
  const [siteUrl, setSiteUrl] = useState("");

  const available = useQuery({
    queryKey: KEYS.connectWordpressAvailable(org.slug),
    queryFn: async () => {
      const res = await fetch(
        `/api/${encodeURIComponent(org.slug)}/wordpress/connect`,
      );
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      return ((await res.json()) as { available: boolean }).available;
    },
    retry: false,
    refetchOnWindowFocus: false,
  });

  const start = useMutation({
    mutationFn: async (force: boolean) => {
      await spendChannelClaim(org.slug, claimId);
      const res = await fetch(
        `/api/${encodeURIComponent(org.slug)}/wordpress/connect`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ siteUrl, force }),
        },
      );
      const data = (await res.json().catch(() => null)) as {
        authorizeUrl?: string;
        error?: string;
      } | null;
      if (!res.ok || !data?.authorizeUrl) {
        throw new StartError(data?.error ?? "failed");
      }
      window.location.assign(data.authorizeUrl);
      // The page is leaving: stay pending, so the button can't be tapped again.
      await new Promise(() => {});
    },
  });

  const who = [provisionalAccount(email) ?? email, org.name]
    .filter(Boolean)
    .join(" · ");

  if (result === "connected" || result === "connected_no_dex") {
    const dex = result === "connected";
    return (
      <ConnectScreen
        connected
        logo={<Logo />}
        title={
          dex
            ? t("common.connectWp.connected")
            : t("common.connectLink.connected", { name: NAME })
        }
        who={who}
        footer={
          dex
            ? t("common.connectLink.connectedNote")
            : t("common.connectWp.dexNeedsAccess")
        }
      >
        <Button size="lg" asChild>
          <a href="whatsapp://">{t("common.connectWp.backToWhatsapp")}</a>
        </Button>
      </ConnectScreen>
    );
  }

  if (result) {
    return (
      <ConnectScreen
        problem="failed"
        logo={<Logo />}
        title={t("common.connectWp.problemTitle")}
        who={who}
        footer={t(messageOf(result))}
      >
        <Button
          size="lg"
          onClick={() =>
            void navigate({
              to: ".",
              search: { claim: claimId },
              replace: true,
            })
          }
        >
          {t("common.connectWp.tryAgain")}
        </Button>
      </ConnectScreen>
    );
  }

  if (available.isPending) return <CenteredSpinner />;
  // A failed check shows the form: starting says what is wrong.
  if (available.data === false) {
    return (
      <ConnectScreen
        problem="unavailable"
        logo={<Logo />}
        title={t("common.connectWp.unavailableTitle")}
        who={who}
        footer={t("common.connectWp.unavailable")}
      />
    );
  }

  const leaving = start.isPending;
  const error =
    !leaving && start.error
      ? start.error instanceof StartError
        ? start.error.message
        : "failed"
      : null;
  return (
    <ConnectScreen
      problem={error ? "failed" : undefined}
      logo={<Logo />}
      title={t("common.connectWp.title")}
      who={who}
      footer={error ? t(messageOf(error)) : t("common.connectWp.description")}
    >
      {!leaving && <SignedInAsNote email={email} />}
      {!leaving && <ChannelClaimNote claim={claim.data} />}
      <form
        className="flex flex-col gap-2 text-left"
        onSubmit={(event) => {
          event.preventDefault();
          start.mutate(false);
        }}
      >
        <Label htmlFor="wordpress-site">
          {t("common.connectWp.siteLabel")}
        </Label>
        <Input
          id="wordpress-site"
          type="text"
          inputMode="url"
          autoComplete="url"
          autoCapitalize="none"
          required
          placeholder={t("common.connectWp.sitePlaceholder")}
          value={siteUrl}
          disabled={leaving}
          onChange={(event) => setSiteUrl(event.target.value)}
        />
        <Button size="lg" type="submit" disabled={leaving || !siteUrl.trim()}>
          {leaving ? (
            <>
              <Spinner className="size-4" />
              {t("common.connectWp.opening")}
            </>
          ) : error ? (
            t("common.connectWp.tryAgain")
          ) : (
            t("common.connectWp.connect")
          )}
        </Button>
      </form>
      {error === "rest_blocked" && (
        <Button
          size="lg"
          variant="outline"
          disabled={leaving}
          onClick={() => start.mutate(true)}
        >
          {t("common.connectWp.continueAnyway")}
        </Button>
      )}
    </ConnectScreen>
  );
}
