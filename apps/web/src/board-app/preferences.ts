/** The page's query client, and the host's theme and language, kept where the
 *  web keeps a person's own. */
import { detectLocale, type Locale } from "@/i18n/locale";
import { translate } from "@/i18n/use-t";
import { LOCALSTORAGE_KEYS } from "@/lib/localstorage-keys";
import {
  PLAN_REFUSAL_CODES,
  planRefusalOf,
  rateLimitWaitOf,
} from "@/lib/studio-tools";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { host } from "./host";

function failureMessage(error: Error): string {
  const refusal = planRefusalOf(error);
  if (!refusal) {
    return error.message || translate("taskBoard.taskBoard.actionError");
  }
  return translate(
    refusal === PLAN_REFUSAL_CODES.aiBudgetExhausted
      ? "settings.paywall.serverRefusedBudget"
      : "settings.paywall.serverRefusedFeature",
  );
}

/** The board says nothing of some changes that failed, such as a move. Here
 *  each one shows its error, unless the board has just shown it. */
function showFailure(error: Error): void {
  const shown = toast.getHistory().length;
  setTimeout(() => {
    if (toast.getHistory().length > shown) return;
    const message = failureMessage(error);
    // Where it doesn't cover the button that tries again.
    toast.error(message, { id: message, position: "top-center" });
  });
}

/** The web's defaults (providers/query-client.ts), without its stored cache. */
export const queryClient = new QueryClient({
  mutationCache: new MutationCache({ onError: showFailure }),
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
