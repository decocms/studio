import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@decocms/ui/components/button.tsx";
import { AuthSplitLayout } from "@/components/auth-split-layout";
import { AuthWait } from "@/components/auth-entry";
import { useT } from "@/i18n/use-t.ts";
import { KEYS } from "@/lib/query-keys";

interface ConsentRequest {
  clientName: string | null;
  redirectTarget: string;
  scopes: string[];
}

const CONSENT_API = "/api/auth/custom/mcp-consent";

async function fetchConsentRequest(
  params: URLSearchParams,
): Promise<ConsentRequest> {
  const query = new URLSearchParams({
    client_id: params.get("client_id") ?? "",
    redirect_uri: params.get("redirect_uri") ?? "",
    scope: params.get("scope") ?? "",
  });
  const res = await fetch(`${CONSENT_API}?${query}`, {
    credentials: "include",
  });
  if (!res.ok) throw new Error(`consent request failed (${res.status})`);
  return (await res.json()) as ConsentRequest;
}

/**
 * Records the answer; the provider replies with where the browser goes next.
 * The provider sent the browser here with the authorization request and its
 * signature in the query; it goes back untouched, so the provider can tell it
 * issued it.
 */
async function answer(accept: boolean, signedQuery: string): Promise<string> {
  const res = await fetch("/api/auth/oauth2/consent", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accept, oauth_query: signedQuery }),
  });
  if (!res.ok) throw new Error(`consent failed (${res.status})`);
  const body = (await res.json()) as { url?: unknown };
  if (typeof body.url !== "string") throw new Error("consent: no redirect");
  return body.url;
}

export default function OAuthConsentRoute() {
  const t = useT();
  const signedQuery = window.location.search.replace(/^\?/, "");
  const params = new URLSearchParams(signedQuery);
  const request = useQuery({
    queryKey: KEYS.mcpOAuthConsent(signedQuery),
    queryFn: () => fetchConsentRequest(params),
    retry: false,
  });

  const decide = useMutation({
    mutationFn: (accept: boolean) => answer(accept, signedQuery),
    onSuccess: (url) => {
      window.location.href = url;
    },
  });

  if (request.isPending) return <AuthWait />;

  return (
    <AuthSplitLayout>
      <div className="flex w-full max-w-sm flex-col gap-5">
        {request.isError || decide.isError || !request.data ? (
          <p className="text-sm text-muted-foreground">
            {t("routes.oauthConsent.unavailable")}
          </p>
        ) : (
          <>
            <h1 className="text-xl font-semibold">
              {t("routes.oauthConsent.title")}
            </h1>
            <p className="text-sm text-muted-foreground">
              {t("routes.oauthConsent.description", {
                client:
                  request.data.clientName ||
                  t("routes.oauthConsent.unknownClient"),
              })}
            </p>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                {t("routes.oauthConsent.redirectLabel")}
              </span>
              <code className="break-all text-sm font-medium">
                {request.data.redirectTarget}
              </code>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                {t("routes.oauthConsent.scopesLabel")}
              </span>
              <span className="text-sm">{request.data.scopes.join(", ")}</span>
            </div>
            <div className="flex gap-2">
              <Button
                variant="outline"
                className="flex-1"
                onClick={() => decide.mutate(false)}
                disabled={decide.isPending}
              >
                {t("routes.oauthConsent.deny")}
              </Button>
              <Button
                className="flex-1"
                onClick={() => decide.mutate(true)}
                disabled={decide.isPending}
              >
                {t("routes.oauthConsent.allow")}
              </Button>
            </div>
          </>
        )}
      </div>
    </AuthSplitLayout>
  );
}
