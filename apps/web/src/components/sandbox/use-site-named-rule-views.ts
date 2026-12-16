import type { NamedRuleViews } from "@/components/sections-editor/named-rule-views";
import { usePanelNavigate } from "@/layouts/main-panel-tabs/use-panel-navigate";

/**
 * Where a variant's test or campaign is managed: the Experiments and Calendar
 * views. Both keep the open thread, so they work in this same draft. A test
 * opens on itself in the Experiments app (`?test=`).
 */
export function useSiteNamedRuleViews(): NamedRuleViews {
  const { openPanel } = usePanelNavigate();
  return {
    open: (kind, name) => {
      if (kind === "campaigns") openPanel("calendar");
      else {
        openPanel("experiments", {
          search: name ? (prev) => ({ ...prev, test: name }) : undefined,
        });
      }
    },
  };
}
