/**
 * The project's "Editor v8" switch (`metadata.editorV8`, read by
 * `isEditorV8Project`), below "Blocks v8 site" in project settings, Site.
 * Shown only to a member who holds `org:manage` (the members who could flip
 * the org flag it replaces); the server checks the same. It saves on its own
 * call (`editorV8` on the update tool), never through the settings form's
 * metadata.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isEditorV8Project } from "@decocms/shared/editor-v8";
import type { VirtualMCPEntity } from "@decocms/shared/sdk/types";
import { Label } from "@decocms/ui/components/label.tsx";
import { Switch } from "@decocms/ui/components/switch.tsx";
import { toast } from "sonner";
import {
  SettingsCard,
  SettingsCardRow,
  SettingsSection,
} from "@/components/settings/settings-section";
import { useCapability } from "@/hooks/use-capability";
import { useT } from "@/i18n/use-t.ts";
import { invalidateVirtualMcpQueries } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";

export function EditorV8Section({
  virtualMcp,
}: {
  virtualMcp: VirtualMCPEntity;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const { granted } = useCapability("org:manage");
  const on = isEditorV8Project(virtualMcp.metadata);
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: (next: boolean) =>
      studio.call("COLLECTION_VIRTUAL_MCP_UPDATE", {
        id: virtualMcp.id,
        data: { editorV8: next },
      }),
    onError: () => toast.error(t("settings.review.updateError")),
    onSettled: () => invalidateVirtualMcpQueries(queryClient, org.id),
  });
  if (!granted) return null;
  const checked = toggle.isPending ? toggle.variables : on;
  return (
    <SettingsSection>
      <SettingsCard>
        <SettingsCardRow>
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5 min-w-0">
              <Label
                htmlFor="editor-v8"
                className="font-normal text-foreground"
              >
                {t("settings.editorV8.title")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings.editorV8.description")}
              </p>
            </div>
            <Switch
              id="editor-v8"
              className="shrink-0"
              checked={checked}
              disabled={toggle.isPending}
              onCheckedChange={(next) => toggle.mutate(next)}
            />
          </div>
        </SettingsCardRow>
      </SettingsCard>
    </SettingsSection>
  );
}
