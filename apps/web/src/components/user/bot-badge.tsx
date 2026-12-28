import { isBotEmail } from "@decocms/shared/auth/bot-account";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useT } from "@/i18n/use-t.ts";

/** Marks a bot account next to its name. Renders nothing for a person. */
export function BotBadge({
  email,
  className,
}: {
  email: string | null | undefined;
  className?: string;
}) {
  const t = useT();
  if (!isBotEmail(email)) return null;
  return (
    <Badge
      variant="agent"
      size="sm"
      title={t("user.botBadge.title")}
      className={cn("shrink-0", className)}
    >
      {t("user.botBadge.label")}
    </Badge>
  );
}
