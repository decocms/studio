/**
 * Where the built-in Dex answers, each place with its switch. This sets the
 * automation's trigger (AUTOMATION_DEX_CHANNELS_SET), not the channel: a
 * connection's own screen has no say in it.
 */

import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { Switch } from "@decocms/ui/components/switch.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useDexChannels, useSetDexChannels } from "@/hooks/use-automations";
import { useChannelConnections } from "@/hooks/use-channel-triggers";
import { useT } from "@/i18n/use-t.ts";
import { ChannelMark } from "@/views/channels/channel-mark.tsx";
import { dexChannelRows } from "./dex-channel-rows.ts";

export function DexChannelSwitches({ automationId }: { automationId: string }) {
  const t = useT();
  const view = useDexChannels(automationId);
  const connections = useChannelConnections();
  const save = useSetDexChannels(automationId);

  if (view.isPending || connections.isPending) {
    return <Skeleton className="h-28 w-full" />;
  }
  if (!view.data || !connections.data) {
    return (
      <p className="text-sm text-muted-foreground">
        {t("automations.dexChannels.failedToLoad")}
      </p>
    );
  }
  const { active, warnings } = view.data;

  return (
    <div className="flex flex-col gap-2 px-3 py-2.5 surface">
      <div className="flex flex-col gap-0.5">
        <span className="text-sm">{t("automations.dexChannels.title")}</span>
        <span className="text-xs text-muted-foreground">
          {active
            ? t("automations.dexChannels.help")
            : t("automations.dexChannels.off")}
        </span>
      </div>
      <ul className="flex flex-col">
        {dexChannelRows(view.data, connections.data).map((row) => (
          <li
            key={row.key}
            className={cn(
              "flex items-center gap-2.5 py-1.5",
              row.nested && "pl-6.5",
            )}
          >
            {!row.nested && (
              <ChannelMark source={row.source} className="size-4" />
            )}
            <span className="min-w-0 flex-1 truncate text-sm">
              {row.label}
              {row.unused && (
                <span className="ml-2 text-xs text-muted-foreground">
                  {t("automations.dexChannels.unused")}
                </span>
              )}
            </span>
            <Switch
              checked={row.on}
              disabled={!active || save.isPending}
              onCheckedChange={() => save.mutate(row.change)}
              aria-label={row.label}
              className="cursor-pointer"
            />
          </li>
        ))}
      </ul>
      {active && warnings.length > 0 && (
        <p className="text-xs text-warning">
          {t("automations.dexChannels.answersTwice")}
        </p>
      )}
    </div>
  );
}
