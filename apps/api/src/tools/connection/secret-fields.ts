/**
 * The configuration keys of a connection that tool responses redact
 * (`configuration_secret_fields`): the ones the connection's MCP declares
 * secret in its state schema, and the secrets Studio's own forms write for the
 * connection's app. The second list makes a secret entered in Studio masked
 * from its first save, whether or not the app's MCP declares it yet, and when
 * its MCP_CONFIGURATION could not be read.
 */

const FORM_SECRETS: readonly {
  appId: string;
  appName: string;
  fields: readonly string[];
}[] = [
  // The Shopify connection form's client credentials (shopify-config-form.tsx).
  { appId: "deco/shopify", appName: "shopify", fields: ["clientSecret"] },
  // The Wake MCP's tokens, which its state schema doesn't mark secret: the
  // admin token reads every order, and the order ingest leases it.
  {
    appId: "deco/wake",
    appName: "wake",
    fields: ["apiToken", "storefrontToken"],
  },
  // The application password the connect-wp link stores
  // (api/routes/wordpress-connect.ts), masked from its first save.
  {
    appId: "deco/wordpress-selfhosted",
    appName: "wordpress-selfhosted",
    fields: ["applicationPassword"],
  },
];

export function connectionSecretFields(
  connection: { app_id?: string | null; app_name?: string | null },
  declared: string[] | null | undefined,
): string[] | null {
  const own = FORM_SECRETS.filter(
    (app) =>
      connection.app_id === app.appId || connection.app_name === app.appName,
  ).flatMap((app) => app.fields);
  if (own.length === 0) return declared ?? null;
  return [...new Set([...(declared ?? []), ...own])];
}
