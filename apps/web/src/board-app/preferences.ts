/** The host's theme and language, kept where the web keeps a person's own. */
import { detectLocale, type Locale } from "@/i18n/locale";
import { LOCALSTORAGE_KEYS } from "@/lib/localstorage-keys";
import { planRefusalOf, rateLimitWaitOf } from "@/lib/studio-tools";
import { QueryClient } from "@tanstack/react-query";
import { host } from "./host";

/** The web's defaults (providers/query-client.ts), without its stored cache. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      retry: (failureCount, error) =>
        planRefusalOf(error) === null &&
        rateLimitWaitOf(error) === null &&
        failureCount < 1,
    },
  },
});

function applyHostPreferences(): void {
  const { theme = "system", locale } = host.getHostContext() ?? {};
  const language: Locale = locale
    ? locale.toLowerCase().startsWith("pt")
      ? "pt-BR"
      : "en"
    : detectLocale();
  const key = LOCALSTORAGE_KEYS.preferences();
  const stored: object = JSON.parse(localStorage.getItem(key) ?? "{}");
  const next = { ...stored, theme, language };
  localStorage.setItem(key, JSON.stringify(next));
  queryClient.setQueryData(
    ["localStorage", key],
    (current: object | undefined) => current && next,
  );
  // Until the board's ThemeProvider is there.
  if (theme !== "system") {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }
}

export function followHostPreferences(): void {
  applyHostPreferences();
  host.addEventListener("hostcontextchanged", applyHostPreferences);
}
