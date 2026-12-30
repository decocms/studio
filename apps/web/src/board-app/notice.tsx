import { useT, type TranslationKey } from "@/i18n/use-t";
import { Button } from "@decocms/ui/components/button.tsx";

/** What the page says when there is no board to show. */
export function Notice({
  text,
  onRetry,
}: {
  text: TranslationKey;
  onRetry?: () => void;
}) {
  const t = useT();
  return (
    <div className="flex h-full min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
      <p className="max-w-sm text-sm text-muted-foreground">{t(text)}</p>
      {onRetry && (
        <Button variant="outline" size="sm" type="button" onClick={onRetry}>
          {t("common.errorBoundary.tryAgain")}
        </Button>
      )}
    </div>
  );
}
