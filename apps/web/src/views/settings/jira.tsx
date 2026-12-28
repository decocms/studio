/**
 * Settings → Tasks: how runs on the task board are reviewed, the system
 * prompt they start with, and the tools agents get. Jira is a channel now
 * (Channels → Jira): its site, boards and webhook are set up there.
 */

import { Page } from "@/components/page";
import {
  AgentToolsSettings,
  ReviewSettings,
} from "@/components/settings/review-settings";
import { SettingsPage } from "@/components/settings/settings-section";
import { useT } from "@/i18n/use-t.ts";
import { TaskSystemPromptSettings } from "./task-system-prompt";

export function OrgTasksSettingsPage() {
  const t = useT();
  return (
    <Page>
      <Page.Content>
        <Page.Container>
          <SettingsPage>
            <Page.Title>{t("settings.nav.tasks")}</Page.Title>
            <ReviewSettings />
            <TaskSystemPromptSettings />
            <AgentToolsSettings />
          </SettingsPage>
        </Page.Container>
      </Page.Content>
    </Page>
  );
}
