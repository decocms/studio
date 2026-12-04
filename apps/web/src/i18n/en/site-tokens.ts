export const siteTokens = {
  "siteTokens.title": "Site tokens",
  "siteTokens.description":
    "Your site passes its site ID and a token to createCMS({ site, token }) to send telemetry. Keep the token on the server.",
  "siteTokens.siteId": "Site ID",
  "siteTokens.siteIdDescription":
    "The site ID can't change: CDN paths, tokens and asset URLs use it.",
  "siteTokens.copySiteId": "Copy site ID",
  "siteTokens.siteIdCopied": "Site ID copied to the clipboard",
  "siteTokens.issue": "Issue token",
  "siteTokens.issuedAgo": "Issued {when}",
  "siteTokens.createdTitle": "Copy your site token",
  "siteTokens.createdDescription":
    "This is the only time it's shown. Store it as a server secret of your site.",
  "siteTokens.copy": "Copy site token",
  "siteTokens.copied": "Site token copied to the clipboard",
  "siteTokens.done": "Done",
  "siteTokens.connectMonitor": "Connect to Monitor",
  "siteTokens.connectMonitorDescription":
    "Send this site's logs, metrics and traces to Monitor. Sites on Cloudflare Workers only.",
  "siteTokens.connectMonitorConfirmTitle": "Connect this site to Monitor?",
  "siteTokens.connectMonitorConfirmDescription":
    "Studio issues a new site token, stores it as the site's DECO_OTEL_AUTH_TOKEN secret, points the site's telemetry at Studio and redeploys the current commit. Telemetry may be rejected until the deploy finishes.",
  "siteTokens.connectMonitorConfirm": "Connect and redeploy",
  "siteTokens.cancel": "Cancel",
  "siteTokens.connectMonitorRedeploying":
    "Connected to Monitor. The site is redeploying.",
  "siteTokens.connectMonitorLive": "Connected to Monitor.",
};
