import { Controller } from "react-hook-form";
import { Switch } from "@decocms/ui/components/switch.tsx";
import {
  SettingsCard,
  SettingsCardItem,
} from "@/components/settings/settings-section";
import { useT } from "@/i18n/use-t";
import type { VirtualMcpFormReturn } from "../types";

/** Whether the agent takes this project's unowned cards on its own. */
export function BoardSettings({
  form,
  onCommit,
}: {
  form: VirtualMcpFormReturn;
  onCommit: () => Promise<unknown>;
}) {
  const t = useT();
  return (
    <SettingsCard>
      <Controller
        name="metadata.boardAutoPickup"
        control={form.control}
        render={({ field }) => (
          <SettingsCardItem
            title={t("virtualMcp.settings.boardAutoPickup.label")}
            description={t("virtualMcp.settings.boardAutoPickup.description")}
            action={
              <Switch
                checked={field.value !== false}
                aria-label={t("virtualMcp.settings.boardAutoPickup.label")}
                onCheckedChange={(on) => {
                  field.onChange(on);
                  void onCommit();
                }}
              />
            }
          />
        )}
      />
    </SettingsCard>
  );
}
