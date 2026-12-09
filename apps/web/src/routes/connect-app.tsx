/**
 * A bot (Dex, in WhatsApp) sent the person this link to connect one app of
 * their org. They have no login: the link is the authorization, checked by
 * the server at every step. "Conectar Webflow ao Dex", for the org, one
 * button; the whole page goes to the app's consent screen (no popup, since
 * WhatsApp's browser has no window to come back to) and comes back here as
 * "Webflow conectado", with the way back to WhatsApp.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useParams, useSearch } from "@tanstack/react-router";
import { z } from "zod";
import {
  type ConnectProblem,
  ConnectScreen,
} from "@/components/connect-screen";
import { useT } from "@/i18n/use-t.ts";
import { connectAppScreen, whatsAppLink } from "@/lib/connect-app";
import { KEYS } from "@/lib/query-keys";

const ClaimSchema = z.object({
  status: z.enum(["ready", "used", "expired"]),
  app: z.object({ name: z.string(), icon: z.string().nullable() }),
  org: z.object({ name: z.string() }),
  bot: z.object({ name: z.string(), phone: z.string().nullable() }),
});

type Claim = z.infer<typeof ClaimSchema>;

const claimPath = (org: string, claimId: string) =>
  `/api/_connect-app/${encodeURIComponent(org)}/${encodeURIComponent(claimId)}`;

/** The link as the server sees it; null when it names nothing. */
async function fetchClaim(org: string, claimId: string): Promise<Claim | null> {
  const res = await fetch(claimPath(org, claimId));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Link read failed (${res.status})`);
  return ClaimSchema.parse(await res.json());
}

class StartError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** Where the app's consent screen is, for this link's attempt. */
async function startOAuth(org: string, claimId: string): Promise<string> {
  const res = await fetch(`${claimPath(org, claimId)}/start`, {
    method: "POST",
  });
  const body = (await res.json().catch(() => null)) as {
    authorize_url?: unknown;
    error?: unknown;
  } | null;
  if (!res.ok || typeof body?.authorize_url !== "string") {
    throw new StartError(
      typeof body?.error === "string" ? body.error : "unavailable",
    );
  }
  return body.authorize_url;
}

/** Only an http(s) URL leaves the page; never a script URL. */
function goTo(url: string) {
  const target = URL.canParse(url) ? new URL(url) : null;
  if (target?.protocol === "https:" || target?.protocol === "http:") {
    window.location.assign(target.href);
  }
}

function CenteredSpinner() {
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

function BackToWhatsApp({ phone }: { phone: string | null }) {
  const t = useT();
  const href = whatsAppLink(phone);
  if (!href) return null;
  return (
    <Button asChild size="lg">
      <a href={href}>{t("common.connectAppScreen.backToWhatsApp")}</a>
    </Button>
  );
}

export default function ConnectAppRoute() {
  const t = useT();
  const { org, claimId } = useParams({ from: "/connect-app/$org/$claimId" });
  const { result } = useSearch({ from: "/connect-app/$org/$claimId" });

  const claim = useQuery({
    queryKey: KEYS.connectAppClaim(org, claimId),
    queryFn: () => fetchClaim(org, claimId),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const start = useMutation({
    mutationFn: () => startOAuth(org, claimId),
    onSuccess: goTo,
    onError: () => claim.refetch(),
  });

  if (claim.isPending) return <CenteredSpinner />;

  if (claim.isError || !claim.data) {
    return (
      <ConnectScreen
        stage="connecting"
        title={
          claim.isError
            ? t("common.connectChannelScreen.loadError")
            : t("common.connectAppScreen.notFoundTitle")
        }
        problem={claim.isError ? "failed" : "notFound"}
        logo={null}
        name=""
        who={null}
        org={null}
        footer={
          claim.isError
            ? undefined
            : t("common.connectAppScreen.askAgainAnyBot")
        }
      >
        {claim.isError && (
          <Button size="lg" onClick={() => claim.refetch()}>
            {t("common.connectAppScreen.tryAgain")}
          </Button>
        )}
      </ConnectScreen>
    );
  }

  const { app, bot } = claim.data;
  const screen = connectAppScreen(claim.data.status, result);
  const common = {
    logo: app.icon,
    name: app.name,
    who: null,
    org: claim.data.org.name,
  };

  switch (screen) {
    case "connected":
      return (
        <ConnectScreen
          {...common}
          stage="connected"
          footer={
            whatsAppLink(bot.phone)
              ? undefined
              : t("common.connectAppScreen.connectedNote")
          }
        >
          <BackToWhatsApp phone={bot.phone} />
        </ConnectScreen>
      );
    case "used":
    case "expired":
      return (
        <ConnectScreen
          {...common}
          stage="connecting"
          problem={screen}
          title={
            screen === "used"
              ? t("common.connectAppScreen.usedTitle")
              : t("common.connectAppScreen.expiredTitle")
          }
          footer={t("common.connectAppScreen.askAgain", { bot: bot.name })}
        >
          <BackToWhatsApp phone={bot.phone} />
        </ConnectScreen>
      );
    case "ready":
    case "declined":
    case "failed": {
      // Once the provider's URL is known the page is leaving: stay "connecting".
      const leaving = start.isPending || start.isSuccess;
      const startError = start.error instanceof StartError ? start.error : null;
      let note: string = t("common.connectChannelScreen.personalLink");
      if (startError?.code === "not_oauth") {
        note = t("common.connectAppScreen.notOAuth", {
          app: app.name,
          bot: bot.name,
        });
      } else if (startError) {
        note = t("common.connectAppScreen.startError", { app: app.name });
      } else if (screen === "declined") {
        note = t("common.connectAppScreen.declined");
      } else if (screen === "failed") {
        note = t("common.connectAppScreen.failed", { app: app.name });
      }
      // Once leaving, the app's logo again: the page goes to it.
      let problem: ConnectProblem | undefined;
      if (!leaving && (startError || screen === "failed")) problem = "failed";
      else if (!leaving && screen === "declined") problem = "declined";
      return (
        <ConnectScreen
          {...common}
          stage="connecting"
          problem={problem}
          title={
            leaving
              ? undefined
              : t("common.connectAppScreen.title", {
                  app: app.name,
                  bot: bot.name,
                })
          }
          footer={leaving ? undefined : note}
        >
          <Button size="lg" disabled={leaving} onClick={() => start.mutate()}>
            {leaving ? (
              <>
                <Spinner className="size-4" />
                {t("common.connectAppScreen.opening", { app: app.name })}
              </>
            ) : screen === "ready" && !startError ? (
              t("common.connectAppScreen.connectButton", { app: app.name })
            ) : (
              t("common.connectAppScreen.tryAgain")
            )}
          </Button>
        </ConnectScreen>
      );
    }
    default: {
      const unknown: never = screen;
      throw new Error(`Unknown screen: ${String(unknown)}`);
    }
  }
}
