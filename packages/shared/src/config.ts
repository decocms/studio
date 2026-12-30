export interface ThemeConfig {
  light?: Record<string, string>;
  dark?: Record<string, string>;
}

/**
 * Authentication capabilities exposed by the public Studio configuration
 * endpoint. This is intentionally distinct from the server's private auth
 * environment configuration.
 */
export interface AuthConfig {
  emailAndPassword: {
    enabled: boolean;
  };
  magicLink: {
    enabled: boolean;
  };
  emailOtp: {
    enabled: boolean;
    /** Number of characters in the emailed sign-in code. */
    length: number;
  };
  passkey: {
    enabled: boolean;
  };
  socialProviders: {
    enabled: boolean;
    providers: {
      name: string;
      icon?: string;
    }[];
  };
  resetPassword: {
    enabled: boolean;
  };
  sso:
    | {
        enabled: true;
        providerId: string;
      }
    | {
        enabled: false;
      };
  /**
   * Whether STDIO connections are allowed. This is only true in local mode,
   * where the server may spawn local commands.
   */
  stdioEnabled: boolean;
  /** Whether the zero-ceremony local authentication mode is active. */
  localMode: boolean;
}

/** Public, unauthenticated deployment configuration consumed by the web app. */
export interface PublicConfig {
  /** Studio release version used to detect a stale browser bundle. */
  version: string;
  theme?: ThemeConfig;
  logo?: string | { light: string; dark: string };
  internalUrl?: string;
  enableDecoImport?: boolean;
  /** Whether the per-site Hosting tab (control-plane BFF proxy) is available. */
  hostingEnabled?: boolean;
  /**
   * Deployment-wide GA switch for the control-plane views (Hosting · E2E · Deco
   * Analytics): when true all three are offered to every org at once, not just
   * deco.cx staff, local dev, or orgs with a view's own flag
   * (`hosting_enabled` / `deco_analytics_enabled` / `e2e_enabled`).
   */
  hostingControlPlaneGa?: boolean;
  /**
   * Deployment-wide GA switch for the Monitor tab (env `MONITOR_GA`),
   * independent of the control-plane trio: when true Monitor is offered to
   * every org at once, not just deco.cx staff, local dev, or orgs with the
   * `monitor_enabled` flag.
   */
  monitorGa?: boolean;
  /**
   * Origins an MCP App may be loaded from with iframe `src` instead of
   * `srcdoc` (env `MCP_APP_URL_ORIGINS`), behind the `editor_v8` org flag.
   * See `@decocms/shared/mcp-apps/app-url`.
   */
  mcpAppUrlOrigins?: string[];
  /** The order monitor runs here: the Orders sub-tab and the Stores tab show. */
  orderMonitorEnabled?: boolean;
  /**
   * Master switch for the tiered-plans feature (env `STUDIO_PLANS_ENABLED`,
   * default OFF). Off → the client asks the gateway for nothing, every feature
   * gate reads as open and the plan card is not rendered; the server-side gate
   * is off too (`core/plan-feature-gate.ts`). It has to be a deployment flag,
   * not just "no gateway configured": deco's own prod HAS a gateway, so
   * shipping this code must not switch plans on with the deploy.
   */
  plansEnabled?: boolean;
  /**
   * Whether the native CDN Monitor tab is available (the stats-lake ClickHouse
   * warehouse is wired). Independent of `hostingEnabled` — it reads the
   * warehouse directly, not the control-plane. GA: any org that owns the site
   * sees the tab, no internal flag.
   */
  monitorEnabled?: boolean;
  /** Whether PageSpeed scores can be measured (the deployment has a key). */
  pageSpeedEnabled?: boolean;
  auth: AuthConfig;
  posthog: { key: string; host: string } | null;
  googleMapsApiKey: string | null;
  runtime: {
    agentSandbox: boolean;
  };
}
