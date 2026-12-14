import type { PermissionCapability } from "@decocms/shared/tools/registry-metadata";
import type { OrganizationRole } from "@/hooks/use-organization-roles";
import type { ConnectionEntity } from "@/sdk";
import type { AiProviderKey } from "@/hooks/collections/use-ai-providers";
import type { TFunction } from "@/i18n/use-t.ts";
import { Panel } from "@/components/panel";
import {
  getCapabilitySections,
  isCapabilityEnabled,
  toggleCapabilityInTools,
} from "@decocms/shared/tools/registry-metadata";
import { CONNECTION_SCOPE_KEY } from "@decocms/shared/auth/connection-scope";
import {
  denyEntry,
  listFromFilter,
  PERMISSION_WILDCARD,
  permissionListFilter,
} from "@decocms/shared/auth/permission-list";
import {
  getProjectScope,
  PROJECT_SCOPE_KEY,
  projectScopeFilter,
} from "@decocms/shared/auth/project-scope";
import { DEFAULT_LOGO, PROVIDER_LOGOS } from "@/utils/ai-providers-logos";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { ToolSetSelector } from "@/components/tool-set-selector.tsx";
import { useMembers } from "@/hooks/use-members";

import { useOrgAuthClient } from "@/hooks/use-org-auth-client";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { track } from "@/lib/posthog-client";
import { getRoleColor, getRoleDotColor } from "@/lib/role-color";
import { useConnections, useProjectContext } from "@/sdk";
import {
  useHostedAiProviderKeys,
  useSuspenseAiProviderModels,
} from "@/hooks/collections/use-ai-providers";
import { Avatar } from "@decocms/ui/components/avatar.tsx";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { BotBadge } from "@/components/user/bot-badge.tsx";
import {
  hasBotRole,
  roleNameFromLabel,
  rolesOf,
} from "@decocms/shared/auth/roles";
import { Button } from "@decocms/ui/components/button.tsx";
import { Checkbox } from "@decocms/ui/components/checkbox.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@decocms/ui/components/alert-dialog.tsx";
import { Switch } from "@decocms/ui/components/switch.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, Suspense, useDeferredValue, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { SearchInput } from "@decocms/ui/components/search-input.tsx";
import { Page } from "@/components/page";
import { IntegrationIcon } from "@/components/integration-icon";
import { ProjectIcon } from "@/components/project-icon";
import { useVirtualMCPsNonBlocking } from "@/sdk/hooks/use-virtual-mcp";
import { scopableProjects } from "@/hooks/use-project-scope";
import { useT } from "@/i18n/use-t.ts";
import {
  SettingsCard,
  SettingsCardItem,
  SettingsSection,
} from "@/components/settings/settings-section";
import {
  AlertTriangle,
  Building02,
  ChevronDown,
  ChevronRight,
  CpuChip01,
  Folder,
  Lock01,
  Plus,
  Users03,
  X,
  ZapSquare,
} from "@untitledui/icons";

// ============================================================================
// Types
// ============================================================================

export type RoleEditorTarget =
  | { kind: "builtin"; role: "owner" | "admin" | "user" }
  | { kind: "custom"; role: OrganizationRole }
  | { kind: "new" };

// ============================================================================
// Zod Schema
// ============================================================================

const roleFormSchema = z.object({
  role: z.object({
    id: z.string().optional(),
    slug: z.string().optional(),
    label: z.string(),
  }),
  allowAllStaticPermissions: z.boolean(),
  staticPermissions: z.array(z.string()),
  toolSet: z.record(z.string(), z.array(z.string())),
  allowAllModels: z.boolean(),
  modelSet: z.record(z.string(), z.array(z.string())),
  allowAllProjects: z.boolean(),
  projectSet: z.array(z.string()),
  /** Projects hidden from a role that otherwise sees all of them. */
  projectExceptions: z.array(z.string()),
  allowAllConnections: z.boolean(),
  /** Connections left out of an all-connections grant. */
  connectionExceptions: z.array(z.string()),
  memberIds: z.array(z.string()),
});

type RoleFormData = z.infer<typeof roleFormSchema>;

// ============================================================================
// Organization Permissions Tab
// ============================================================================

interface OrgPermissionsTabProps {
  allowAllStaticPermissions: boolean;
  staticPermissions: string[];
  onAllowAllChange: (allowAll: boolean) => void;
  onPermissionsChange: (permissions: string[]) => void;
  readOnly?: boolean;
  searchQuery: string;
}

function makeToggle(
  t: TFunction,
  checked: boolean,
  readOnly: boolean,
  onToggle: () => void,
) {
  const sw = (
    <Switch checked={checked} disabled={readOnly} onCheckedChange={onToggle} />
  );
  if (!readOnly) return sw;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <div>{sw}</div>
        </TooltipTrigger>
        <TooltipContent>
          <p>
            {t("settings.orgRoleDetail.builtinRolePermissionsCannotBeChanged")}
          </p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function OrgPermissionsTab({
  allowAllStaticPermissions,
  staticPermissions,
  onAllowAllChange,
  onPermissionsChange,
  readOnly = false,
  searchQuery,
}: OrgPermissionsTabProps) {
  const t = useT();
  const deferredQuery = useDeferredValue(searchQuery.trim().toLowerCase());
  const sections = getCapabilitySections();

  const toggleCapability = (
    cap: PermissionCapability,
    currentEnabled: boolean,
  ) => {
    if (readOnly) return;
    if (allowAllStaticPermissions && currentEnabled) {
      const allTools = sections
        .flatMap((s) => s.capabilities)
        .flatMap((c) => c.tools);
      onAllowAllChange(false);
      onPermissionsChange(allTools.filter((t) => !cap.tools.includes(t)));
      return;
    }
    if (allowAllStaticPermissions) return;
    onPermissionsChange(
      toggleCapabilityInTools(cap, staticPermissions, !currentEnabled),
    );
  };

  const filteredSections = sections
    .map(({ section, capabilities }) => ({
      section,
      capabilities: capabilities.filter(
        (cap) =>
          !deferredQuery ||
          cap.label.toLowerCase().includes(deferredQuery) ||
          cap.description.toLowerCase().includes(deferredQuery),
      ),
    }))
    .filter((s) => s.capabilities.length > 0);

  return (
    <div>
      <div className="flex flex-col gap-10 py-4">
        <SettingsSection title={t("settings.orgRoleDetail.general")}>
          <SettingsCard>
            <SettingsCardItem
              title={t("settings.orgRoleDetail.allOrgPermissions")}
              description={t(
                "settings.orgRoleDetail.grantFullAccessToAllFeaturesBelow",
              )}
              action={makeToggle(t, allowAllStaticPermissions, readOnly, () => {
                onAllowAllChange(!allowAllStaticPermissions);
                onPermissionsChange([]);
              })}
              onClick={
                readOnly
                  ? undefined
                  : () => {
                      onAllowAllChange(!allowAllStaticPermissions);
                      onPermissionsChange([]);
                    }
              }
            />
          </SettingsCard>
        </SettingsSection>

        {filteredSections.length === 0 && deferredQuery ? (
          <p className="text-sm text-muted-foreground py-4">
            {t("settings.orgRoleDetail.noPermissionsMatch", { searchQuery })}
          </p>
        ) : (
          filteredSections.map(({ section, capabilities }) => (
            <SettingsSection key={section} title={section}>
              <SettingsCard>
                {capabilities.map((cap) => {
                  const enabled = isCapabilityEnabled(
                    cap,
                    staticPermissions,
                    allowAllStaticPermissions,
                  );
                  return (
                    <SettingsCardItem
                      key={cap.id}
                      title={
                        <span className="flex items-center gap-1.5">
                          {cap.label}
                          {cap.dangerous && (
                            <AlertTriangle
                              size={12}
                              className="text-warning shrink-0"
                            />
                          )}
                        </span>
                      }
                      description={cap.description}
                      action={makeToggle(t, enabled, readOnly, () =>
                        toggleCapability(cap, enabled),
                      )}
                      onClick={
                        readOnly
                          ? undefined
                          : () => toggleCapability(cap, enabled)
                      }
                    />
                  );
                })}
              </SettingsCard>
            </SettingsSection>
          ))
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Models Permissions Tab
// ============================================================================

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
};

const SUB_PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  "meta-llama": "Meta",
  mistralai: "Mistral",
  "x-ai": "xAI",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  moonshotai: "MoonshotAI",
  nvidia: "NVIDIA",
  perplexity: "Perplexity",
  cohere: "Cohere",
  amazon: "Amazon",
  microsoft: "Microsoft",
  "z-ai": "Z.ai",
  "ibm-granite": "IBM Granite",
  alibaba: "Alibaba",
  baidu: "Baidu",
  bytedance: "ByteDance",
  tencent: "Tencent",
  minimax: "MiniMax",
  nousresearch: "Nous Research",
  allenai: "Allen AI",
  inception: "Inception",
};

function getSubProviderId(modelId: string, fallback: string): string {
  const slash = modelId.indexOf("/");
  const raw = slash > 0 ? modelId.slice(0, slash) : fallback;
  // OpenRouter prefixes BYOK / passthrough providers with `~` (e.g.
  // `~anthropic/claude-...`); normalize so they group with the canonical id.
  return raw.startsWith("~") ? raw.slice(1) : raw;
}

function getSubProviderDisplayName(id: string): string {
  return SUB_PROVIDER_DISPLAY_NAMES[id] ?? PROVIDER_DISPLAY_NAMES[id] ?? id;
}

function stripTitlePrefix(title: string): string {
  // OpenRouter titles look like "Anthropic: Claude Haiku Latest" — strip the
  // "<sub-provider>: " prefix since it's redundant under a grouped header.
  const colon = title.indexOf(": ");
  return colon > 0 && colon < 32 ? title.slice(colon + 2) : title;
}

interface ModelsPermissionsTabProps {
  allowAllModels: boolean;
  modelSet: Record<string, string[]>;
  onAllowAllChange: (allowAll: boolean) => void;
  onModelSetChange: (modelSet: Record<string, string[]>) => void;
  readOnly?: boolean;
  searchQuery: string;
}

const MODELS_PAGE_SIZE = 30;

type GroupedModel = {
  id: string;
  title: string;
  logo: string | null;
};

function SubProviderGroup({
  connectionId,
  subProviderId,
  subProviderName,
  groupLogo,
  models,
  allConnectionModelIds,
  selectedModels,
  allowAllModels,
  allConnectionModelsSelected,
  onToggleModel,
  onExitAllowAll,
  readOnly,
  defaultExpanded,
}: {
  connectionId: string;
  subProviderId: string;
  subProviderName: string;
  groupLogo: string | null;
  models: GroupedModel[];
  allConnectionModelIds: string[];
  selectedModels: string[];
  allowAllModels: boolean;
  allConnectionModelsSelected: boolean;
  onToggleModel: (keyId: string, modelId: string) => void;
  onExitAllowAll: (
    keyId: string,
    allModelIds: string[],
    excludeModelId: string,
  ) => void;
  readOnly: boolean;
  defaultExpanded: boolean;
}) {
  const t = useT();
  const [userExpanded, setUserExpanded] = useState(defaultExpanded);
  // Honor `defaultExpanded` whenever it's true (e.g. active search) so
  // matching groups expand automatically even after the user collapsed them
  // earlier.
  const expanded = defaultExpanded || userExpanded;
  const setExpanded = setUserExpanded;
  const [visibleCount, setVisibleCount] = useState(MODELS_PAGE_SIZE);

  const isModelEnabled = (modelId: string) =>
    allowAllModels ||
    allConnectionModelsSelected ||
    selectedModels.includes("*") ||
    selectedModels.includes(modelId);

  const enabledCount = models.filter((m) => isModelEnabled(m.id)).length;
  const visibleModels = models.slice(0, visibleCount);
  const hasMore = models.length > visibleCount;

  return (
    <div className="border border-border rounded-lg overflow-hidden bg-card">
      <div
        className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-accent cursor-pointer"
        onClick={() => setExpanded((e) => !e)}
      >
        <div className="flex items-center gap-3 flex-1 min-w-0">
          <IntegrationIcon
            icon={groupLogo ?? PROVIDER_LOGOS[subProviderId] ?? DEFAULT_LOGO}
            name={subProviderName}
            size="sm"
          />
          <span className="text-sm font-medium truncate">
            {subProviderName}
          </span>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <Badge variant="muted">
            {t("settings.orgRoleDetail.enabledCount", {
              enabledCount,
              total: models.length,
            })}
          </Badge>
          {expanded ? (
            <ChevronDown size={16} className="text-muted-foreground shrink-0" />
          ) : (
            <ChevronRight
              size={16}
              className="text-muted-foreground shrink-0"
            />
          )}
        </div>
      </div>
      {expanded && (
        <div className="border-t border-border bg-muted/20">
          {visibleModels.map((model) => {
            const isEnabled = isModelEnabled(model.id);
            const handleToggle = () => {
              if (readOnly) return;
              if (allowAllModels) {
                onExitAllowAll(connectionId, allConnectionModelIds, model.id);
                return;
              }
              onToggleModel(connectionId, model.id);
            };
            return (
              <div
                key={model.id}
                className={cn(
                  "flex items-center justify-between gap-3 px-4 py-3 border-b border-border last:border-b-0",
                  !readOnly && "hover:bg-accent cursor-pointer",
                )}
                onClick={handleToggle}
              >
                <div className="flex items-center gap-2 flex-1 min-w-0">
                  <span className="text-sm truncate">{model.title}</span>
                </div>
                <div onClick={(e) => e.stopPropagation()}>
                  {readOnly ? (
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div>
                            <Switch
                              checked={isEnabled}
                              disabled
                              onCheckedChange={() => {}}
                            />
                          </div>
                        </TooltipTrigger>
                        <TooltipContent>
                          <p>
                            {t(
                              "settings.orgRoleDetail.builtinRolePermissionsCannotBeChanged",
                            )}
                          </p>
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  ) : (
                    <Switch
                      checked={isEnabled}
                      onCheckedChange={handleToggle}
                    />
                  )}
                </div>
              </div>
            );
          })}
          {hasMore && (
            <button
              type="button"
              className="w-full px-4 py-2 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              onClick={() => setVisibleCount((c) => c + MODELS_PAGE_SIZE)}
            >
              {t("settings.orgRoleDetail.showMore", {
                remaining: models.length - visibleCount,
              })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ConnectionModelsSection({
  connection,
  selectedModels,
  allowAllModels,
  onToggleModel,
  onExitAllowAll,
  allConnectionModelsSelected,
  searchQuery,
  readOnly,
}: {
  connection: AiProviderKey;
  selectedModels: string[];
  allowAllModels: boolean;
  onToggleModel: (keyId: string, modelId: string) => void;
  onExitAllowAll: (
    keyId: string,
    allModelIds: string[],
    excludeModelId: string,
  ) => void;
  allConnectionModelsSelected: boolean;
  searchQuery: string;
  readOnly: boolean;
}) {
  const rawModels = useSuspenseAiProviderModels(connection.id);
  const models = rawModels
    .filter((m, i, arr) => arr.findIndex((x) => x.modelId === m.modelId) === i)
    .map((m) => ({ ...m, id: m.modelId, provider: connection.label }));

  const q = searchQuery.trim().toLowerCase();
  const filteredModels = q
    ? models.filter(
        (m) =>
          m.title.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          m.provider?.toLowerCase().includes(q),
      )
    : models;

  if (filteredModels.length === 0) return null;

  const groupsMap = new Map<
    string,
    { models: GroupedModel[]; logo: string | null }
  >();
  for (const m of filteredModels) {
    const subId = getSubProviderId(m.id, connection.providerId);
    const entry = groupsMap.get(subId) ?? { models: [], logo: null };
    entry.models.push({
      id: m.id,
      title: stripTitlePrefix(m.title),
      logo: m.logo,
    });
    if (!entry.logo && m.logo) entry.logo = m.logo;
    groupsMap.set(subId, entry);
  }
  const groups = Array.from(groupsMap.entries())
    .map(([id, entry]) => ({
      id,
      name: getSubProviderDisplayName(id),
      logo: entry.logo,
      models: entry.models,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Auto-expand when there's only one group, or when actively searching.
  const autoExpand = groups.length === 1 || q.length > 0;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <img
          src={PROVIDER_LOGOS[connection.providerId] ?? DEFAULT_LOGO}
          alt={connection.providerId}
          className="w-4 h-4 rounded-sm dark:bg-white dark:rounded-sm dark:p-px"
        />
        <h4 className="text-sm font-medium">
          {PROVIDER_DISPLAY_NAMES[connection.providerId] ??
            connection.providerId}
        </h4>
      </div>
      <div className="flex flex-col gap-3">
        {groups.map((group) => (
          <SubProviderGroup
            key={group.id}
            connectionId={connection.id}
            subProviderId={group.id}
            subProviderName={group.name}
            groupLogo={group.logo}
            models={group.models}
            allConnectionModelIds={models.map((m) => m.id)}
            selectedModels={selectedModels}
            allowAllModels={allowAllModels}
            allConnectionModelsSelected={allConnectionModelsSelected}
            onToggleModel={onToggleModel}
            onExitAllowAll={onExitAllowAll}
            readOnly={readOnly}
            defaultExpanded={autoExpand}
          />
        ))}
      </div>
    </div>
  );
}

function ModelsPermissionsTab({
  allowAllModels,
  modelSet,
  onAllowAllChange,
  onModelSetChange,
  readOnly = false,
  searchQuery,
}: ModelsPermissionsTabProps) {
  const t = useT();
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const allModelsConnections = useHostedAiProviderKeys();

  const toggleModel = (connectionId: string, modelId: string) => {
    const current = modelSet[connectionId] ?? [];
    const newModelSet = { ...modelSet };
    if (current.includes(modelId)) {
      const filtered = current.filter((m) => m !== modelId);
      if (filtered.length === 0) {
        delete newModelSet[connectionId];
      } else {
        newModelSet[connectionId] = filtered;
      }
    } else {
      newModelSet[connectionId] = [...current, modelId];
    }
    onModelSetChange(newModelSet);
  };

  // Switch from "all models" to a specific selection while preserving every
  // model in the clicked connection except the one the user just turned off.
  const exitAllowAll = (
    connectionId: string,
    allModelIds: string[],
    excludeModelId: string,
  ) => {
    onAllowAllChange(false);
    onModelSetChange({
      ...modelSet,
      [connectionId]: allModelIds.filter((id) => id !== excludeModelId),
    });
  };

  return (
    <div className="flex flex-col h-full overflow-auto gap-6 pb-6">
      <div
        className={cn(
          "flex items-center justify-between px-4 py-3 rounded-lg border border-border bg-card",
          !readOnly && "hover:bg-accent cursor-pointer",
        )}
        onClick={() => {
          if (readOnly) return;
          const newValue = !allowAllModels;
          onAllowAllChange(newValue);
          if (newValue) onModelSetChange({});
        }}
      >
        <span className="text-sm font-medium">
          {t("settings.orgRoleDetail.allModels")}
        </span>
        <div onClick={(e) => e.stopPropagation()}>
          {readOnly ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <div>
                    <Switch
                      checked={allowAllModels}
                      disabled
                      onCheckedChange={() => {}}
                    />
                  </div>
                </TooltipTrigger>
                <TooltipContent>
                  <p>
                    {t(
                      "settings.orgRoleDetail.builtinRolePermissionsCannotBeChanged",
                    )}
                  </p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <Switch
              checked={allowAllModels}
              onCheckedChange={(checked) => {
                onAllowAllChange(checked);
                if (checked) onModelSetChange({});
              }}
            />
          )}
        </div>
      </div>
      {allModelsConnections.length === 0 ? (
        <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
          {t("settings.orgRoleDetail.noLlmConnectionsConfigured")}
        </div>
      ) : (
        allModelsConnections.map((conn) => (
          <Suspense
            key={conn.id}
            fallback={
              <div className="px-4 py-3 flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner className="size-4" />
                {t("settings.orgRoleDetail.loadingModels")}
              </div>
            }
          >
            <ConnectionModelsSection
              connection={conn}
              selectedModels={modelSet[conn.id] ?? []}
              allowAllModels={allowAllModels}
              onToggleModel={toggleModel}
              onExitAllowAll={exitAllowAll}
              allConnectionModelsSelected={(modelSet[conn.id] ?? []).includes(
                "*",
              )}
              searchQuery={deferredSearchQuery}
              readOnly={readOnly}
            />
          </Suspense>
        ))
      )}
    </div>
  );
}

// Projects Permissions Tab — scope a role to a specific set of projects.
interface ProjectsPermissionsTabProps {
  allowAllProjects: boolean;
  projectSet: string[];
  projectExceptions: string[];
  onAllowAllChange: (allowAll: boolean) => void;
  onProjectSetChange: (projectSet: string[]) => void;
  onProjectExceptionsChange: (projectExceptions: string[]) => void;
  readOnly?: boolean;
  searchQuery: string;
}

function ProjectsPermissionsTab({
  allowAllProjects,
  projectSet,
  projectExceptions,
  onAllowAllChange,
  onProjectSetChange,
  onProjectExceptionsChange,
  readOnly = false,
  searchQuery,
}: ProjectsPermissionsTabProps) {
  const t = useT();
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const virtualMcps = useVirtualMCPsNonBlocking();
  const projects = scopableProjects(virtualMcps);

  const q = deferredSearchQuery.trim().toLowerCase();
  const filteredProjects = q
    ? projects.filter((p) => p.title.toLowerCase().includes(q))
    : projects;

  const toggleProject = (projectId: string) => {
    // Under "all", an unchecked project is an exception, so projects created
    // later stay visible to the role.
    const [list, onChange] = allowAllProjects
      ? [projectExceptions, onProjectExceptionsChange]
      : [projectSet, onProjectSetChange];
    onChange(
      list.includes(projectId)
        ? list.filter((id) => id !== projectId)
        : [...list, projectId],
    );
  };

  const setAllowAll = (allowAll: boolean) => {
    onAllowAllChange(allowAll);
    onProjectSetChange([]);
    onProjectExceptionsChange([]);
  };

  return (
    <div className="flex flex-col h-full overflow-auto gap-6 p-4">
      <div
        className={cn(
          "flex items-center justify-between px-4 py-3 rounded-lg border border-border bg-card",
          !readOnly && "hover:bg-accent cursor-pointer",
        )}
        onClick={() => {
          if (readOnly) return;
          setAllowAll(!allowAllProjects);
        }}
      >
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">
            {t("settings.orgRoleDetail.allProjects")}
          </span>
          <span className="text-xs text-muted-foreground">
            {t("settings.orgRoleDetail.allProjectsDescription")}
          </span>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          {readOnly ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <div>
                    <Switch
                      checked={allowAllProjects}
                      disabled
                      onCheckedChange={() => {}}
                    />
                  </div>
                </TooltipTrigger>
                <TooltipContent>
                  <p>
                    {t(
                      "settings.orgRoleDetail.builtinRolePermissionsCannotBeChanged",
                    )}
                  </p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <Switch checked={allowAllProjects} onCheckedChange={setAllowAll} />
          )}
        </div>
      </div>

      {projects.length === 0 ? (
        <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
          {t("settings.orgRoleDetail.noProjectsAvailable")}
        </div>
      ) : filteredProjects.length === 0 ? (
        <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
          {t("settings.orgRoleDetail.noProjectsMatch", { searchQuery })}
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          {filteredProjects.map((project) => {
            const checked = allowAllProjects
              ? !projectExceptions.includes(project.id)
              : projectSet.includes(project.id);
            return (
              <label
                key={project.id}
                className={cn(
                  "flex items-center gap-3 px-3 py-2 rounded-lg border border-transparent",
                  readOnly
                    ? "cursor-default"
                    : "hover:bg-accent cursor-pointer",
                )}
              >
                <Checkbox
                  checked={checked}
                  disabled={readOnly}
                  onCheckedChange={() => {
                    if (readOnly) return;
                    toggleProject(project.id);
                  }}
                />
                <ProjectIcon icon={project.icon} name={project.title} />
                <span className="text-sm truncate">{project.title}</span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Connections Permissions Tab
// ============================================================================

interface ConnectionsPermissionsTabProps {
  allowAllConnections: boolean;
  connectionExceptions: string[];
  onAllowAllChange: (allowAll: boolean) => void;
  onConnectionExceptionsChange: (connectionExceptions: string[]) => void;
  readOnly?: boolean;
  searchQuery: string;
  /** The per-connection tool picker, shown when not granting everything. */
  children: ReactNode;
}

function ConnectionsPermissionsTab({
  allowAllConnections,
  connectionExceptions,
  onAllowAllChange,
  onConnectionExceptionsChange,
  readOnly = false,
  searchQuery,
  children,
}: ConnectionsPermissionsTabProps) {
  const t = useT();
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const connections = useConnections();

  const q = deferredSearchQuery.trim().toLowerCase();
  const filteredConnections = q
    ? connections.filter((c) => c.title.toLowerCase().includes(q))
    : connections;

  const toggleConnection = (connectionId: string) => {
    onConnectionExceptionsChange(
      connectionExceptions.includes(connectionId)
        ? connectionExceptions.filter((id) => id !== connectionId)
        : [...connectionExceptions, connectionId],
    );
  };

  return (
    <div className="flex flex-col h-full">
      <div
        className={cn(
          "flex items-center justify-between px-4 py-3 border-b border-border",
          !readOnly && "hover:bg-accent cursor-pointer",
        )}
        onClick={() => {
          if (readOnly) return;
          onAllowAllChange(!allowAllConnections);
        }}
      >
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">
            {t("settings.orgRoleDetail.allConnections")}
          </span>
          <span className="text-xs text-muted-foreground">
            {t("settings.orgRoleDetail.allConnectionsDescription")}
          </span>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          {makeToggle(t, allowAllConnections, readOnly, () =>
            onAllowAllChange(!allowAllConnections),
          )}
        </div>
      </div>

      {allowAllConnections ? (
        <div className="flex-1 min-h-0 overflow-auto p-4 flex flex-col gap-1">
          {filteredConnections.map((connection) => (
            <label
              key={connection.id}
              className={cn(
                "flex items-center gap-3 px-3 py-2 rounded-lg border border-transparent",
                readOnly ? "cursor-default" : "hover:bg-accent cursor-pointer",
              )}
            >
              <Checkbox
                checked={!connectionExceptions.includes(connection.id)}
                disabled={readOnly}
                onCheckedChange={() => {
                  if (readOnly) return;
                  toggleConnection(connection.id);
                }}
              />
              <IntegrationIcon
                icon={connection.icon}
                name={connection.title}
                size="sm"
              />
              <span className="text-sm truncate">{connection.title}</span>
            </label>
          ))}
        </div>
      ) : (
        <div className="flex-1 min-h-0">{children}</div>
      )}
    </div>
  );
}

// ============================================================================
// Add Member Dialog
// ============================================================================

function AddMemberDialog({
  open,
  onOpenChange,
  selectedMemberIds,
  onAddMembers,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedMemberIds: string[];
  onAddMembers: (memberIds: string[]) => void;
}) {
  const t = useT();
  const [searchQuery, setSearchQuery] = useState("");
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [pendingMemberIds, setPendingMemberIds] = useState<string[]>([]);

  const { data } = useMembers();
  const members = data?.data?.members ?? [];
  type Member = (typeof members)[number];

  const filteredMembers = members.filter((member: Member) => {
    const q = deferredSearchQuery.toLowerCase();
    return (
      member.user?.name?.toLowerCase().includes(q) ||
      member.user?.email?.toLowerCase().includes(q)
    );
  });

  const handleAdd = () => {
    onAddMembers(pendingMemberIds);
    setPendingMemberIds([]);
    onOpenChange(false);
  };

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="sm:max-w-md p-0">
        <AlertDialogHeader className="px-6 pt-6">
          <AlertDialogTitle>
            {t("settings.orgRoleDetail.addMembersToRole")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("settings.orgRoleDetail.selectMembersToAddToThisRole")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col h-80">
          <div className="border-b border-border px-4 py-3">
            <SearchInput
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder={t("settings.orgRoleDetail.searchMembers")}
              className="w-full"
            />
          </div>
          <div className="flex-1 overflow-auto">
            {filteredMembers.length === 0 ? (
              <div className="flex items-center justify-center h-full px-6">
                <p className="text-sm text-muted-foreground">
                  {searchQuery
                    ? t("settings.orgRoleDetail.noMembersFound")
                    : t("settings.orgRoleDetail.noMembersAvailable")}
                </p>
              </div>
            ) : (
              <div className="px-6 py-2 space-y-1">
                {filteredMembers.map((member: Member) => {
                  const eligible =
                    member.role !== "owner" && !hasBotRole(member.role);
                  const alreadyInRole = selectedMemberIds.includes(member.id);
                  const isSelected = pendingMemberIds.includes(member.id);
                  return (
                    <label
                      key={member.id}
                      className={cn(
                        "flex items-center gap-3 p-2 rounded-lg",
                        !eligible || alreadyInRole
                          ? "opacity-50 cursor-not-allowed"
                          : "cursor-pointer hover:bg-accent",
                      )}
                    >
                      <Checkbox
                        checked={isSelected || alreadyInRole}
                        onCheckedChange={() => {
                          if (!eligible || alreadyInRole) return;
                          setPendingMemberIds((prev) =>
                            prev.includes(member.id)
                              ? prev.filter((id) => id !== member.id)
                              : [...prev, member.id],
                          );
                        }}
                        disabled={!eligible || alreadyInRole}
                      />
                      <Avatar
                        url={member.user?.image ?? undefined}
                        fallback={member.user?.name ?? "?"}
                        shape="circle"
                        size="sm"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <p className="text-sm font-medium truncate">
                            {member.user?.name ||
                              t("settings.orgRoleDetail.unknown")}
                          </p>
                          <BotBadge email={member.user?.email} />
                        </div>
                        <p className="text-xs text-muted-foreground truncate">
                          {member.user?.email}
                        </p>
                      </div>
                      {!eligible && (
                        <Badge variant="secondary" className="shrink-0">
                          {t("settings.orgRoleDetail.owner")}
                        </Badge>
                      )}
                      {alreadyInRole && eligible && (
                        <Badge variant="outline" className="shrink-0">
                          {t("settings.orgRoleDetail.added")}
                        </Badge>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        <AlertDialogFooter className="px-6 pb-6">
          <AlertDialogCancel>
            {t("settings.orgRoleDetail.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={handleAdd}
            disabled={pendingMemberIds.length === 0}
          >
            {t("settings.orgRoleDetail.addWithCount", {
              count: pendingMemberIds.length,
            })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// ============================================================================
// Members Tab
// ============================================================================

function MembersTabContent({
  memberIds,
  onMemberIdsChange,
  readOnly = false,
  readOnlyMessage = undefined,
  searchQuery,
  addMemberDialogOpen,
  onAddMemberDialogOpenChange,
}: {
  memberIds: string[];
  onMemberIdsChange: (memberIds: string[]) => void;
  readOnly?: boolean;
  readOnlyMessage?: string;
  searchQuery: string;
  addMemberDialogOpen: boolean;
  onAddMemberDialogOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const deferredSearchQuery = useDeferredValue(searchQuery);

  const { data } = useMembers();
  const members = data?.data?.members ?? [];
  type Member = (typeof members)[number];

  const roleMembers = members.filter((m: Member) => memberIds.includes(m.id));
  const filteredMembers = roleMembers.filter((member: Member) => {
    const q = deferredSearchQuery.toLowerCase();
    return (
      member.user?.name?.toLowerCase().includes(q) ||
      member.user?.email?.toLowerCase().includes(q)
    );
  });

  const displayReadOnlyMessage =
    readOnlyMessage ??
    t("settings.orgRoleDetail.ownerMembershipCannotBeChanged");

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 overflow-auto">
        {roleMembers.length === 0 ? (
          <div className="flex items-center justify-center h-full">
            <div className="text-center">
              <h3 className="text-base font-medium mb-1">
                {t("settings.orgRoleDetail.noMembers")}
              </h3>
              <p className="text-sm text-muted-foreground">
                {t("settings.orgRoleDetail.addMembersToGrantPermissions")}
              </p>
            </div>
          </div>
        ) : filteredMembers.length === 0 ? (
          <div className="flex items-center justify-center h-full">
            <p className="text-sm text-muted-foreground">
              {t("settings.orgRoleDetail.noMembersMatch", { searchQuery })}
            </p>
          </div>
        ) : (
          <div className="p-4 space-y-2">
            {filteredMembers.map((member: Member) => (
              <div
                key={member.id}
                className="flex items-center gap-3 p-3 rounded-lg bg-muted/30"
              >
                <Avatar
                  url={member.user?.image ?? undefined}
                  fallback={member.user?.name ?? "?"}
                  shape="circle"
                  size="sm"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <p className="text-sm font-medium truncate">
                      {member.user?.name || t("settings.orgRoleDetail.unknown")}
                    </p>
                    <BotBadge email={member.user?.email} />
                  </div>
                  <p className="text-xs text-muted-foreground truncate">
                    {member.user?.email}
                  </p>
                </div>
                {readOnly || hasBotRole(member.role) ? (
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled
                            aria-label={t(
                              "settings.orgRoleDetail.removeMember",
                              {
                                name:
                                  member.user?.name ||
                                  t("settings.orgRoleDetail.unknown"),
                              },
                            )}
                          >
                            <X size={16} />
                          </Button>
                        </div>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p>
                          {readOnly
                            ? displayReadOnlyMessage
                            : t("orgs.members.botRoleManaged")}
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t("settings.orgRoleDetail.removeMember", {
                      name:
                        member.user?.name ||
                        t("settings.orgRoleDetail.unknown"),
                    })}
                    onClick={() =>
                      onMemberIdsChange(
                        memberIds.filter((id) => id !== member.id),
                      )
                    }
                  >
                    <X size={16} />
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      <AddMemberDialog
        open={addMemberDialogOpen}
        onOpenChange={onAddMemberDialogOpenChange}
        selectedMemberIds={memberIds}
        onAddMembers={(ids) => onMemberIdsChange([...memberIds, ...ids])}
      />
    </div>
  );
}

function MembersTab(props: {
  memberIds: string[];
  onMemberIdsChange: (memberIds: string[]) => void;
  readOnly?: boolean;
  readOnlyMessage?: string;
  searchQuery: string;
  addMemberDialogOpen: boolean;
  onAddMemberDialogOpenChange: (open: boolean) => void;
}) {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full">
          <Spinner className="size-6 text-muted-foreground" />
        </div>
      }
    >
      <MembersTabContent {...props} />
    </Suspense>
  );
}

// ============================================================================
// Built-in Role Helpers
// ============================================================================

const BUILTIN_ROLE_PERMISSIONS: Record<"owner" | "admin" | "user", string[]> = {
  owner: [],
  admin: [],
  user: [],
};

type MemberLike = { id: string; role: string };

function loadBuiltinRoleIntoForm(
  role: "owner" | "admin" | "user",
  members: Array<{ id: string; role: string }>,
  storedData?: { id?: string; permission?: Record<string, string[]> },
  connections?: ConnectionEntity[],
): RoleFormData {
  if (storedData?.permission != null && connections) {
    return convertRoleToFormData(
      {
        id: storedData.id,
        role,
        label: role.charAt(0).toUpperCase() + role.slice(1),
        isBuiltin: true,
        permission: storedData.permission,
      },
      members,
      connections,
    );
  }
  const isOwnerOrAdmin = role === "owner" || role === "admin";
  return {
    role: {
      id: storedData?.id,
      slug: role,
      label: role.charAt(0).toUpperCase() + role.slice(1),
    },
    allowAllStaticPermissions: isOwnerOrAdmin,
    staticPermissions: BUILTIN_ROLE_PERMISSIONS[role],
    toolSet: {},
    allowAllModels: true,
    modelSet: {},
    allowAllProjects: true,
    projectSet: [],
    projectExceptions: [],
    allowAllConnections: isOwnerOrAdmin,
    connectionExceptions: [],
    memberIds: members
      .filter((m) => rolesOf(m.role).includes(role))
      .map((m) => m.id),
  };
}

function convertRoleToFormData(
  role: OrganizationRole,
  members: MemberLike[],
  connections: ConnectionEntity[],
): RoleFormData {
  const permission = role.permission || {};
  const selfPerms = permission["self"] || [];
  const hasAllStaticPerms = selfPerms.includes("*");
  const staticPerms = hasAllStaticPerms
    ? []
    : selfPerms.filter((p) => p !== "*");

  const toolSet: Record<string, string[]> = {};
  for (const [key, tools] of Object.entries(permission)) {
    if (
      key === "self" ||
      key === "models" ||
      key === PROJECT_SCOPE_KEY ||
      key === CONNECTION_SCOPE_KEY
    )
      continue;
    if (key === "*") {
      for (const conn of connections) {
        toolSet[conn.id] = tools.includes("*")
          ? (conn.tools?.map((t) => t.name) ?? [])
          : tools;
      }
    } else {
      const conn = connections.find((c) => c.id === key);
      if (conn) {
        toolSet[key] = tools.includes("*")
          ? (conn.tools?.map((t) => t.name) ?? [])
          : tools;
      }
    }
  }

  const modelsEntries = permission["models"] || [];
  const hasAllModels =
    modelsEntries.length === 0 || modelsEntries.includes("*:*");
  const modelSet: Record<string, string[]> = {};
  if (!hasAllModels) {
    for (const entry of modelsEntries) {
      const colonIdx = entry.indexOf(":");
      if (colonIdx === -1) continue;
      const keyId = entry.slice(0, colonIdx);
      const modelId = entry.slice(colonIdx + 1);
      if (!modelSet[keyId]) modelSet[keyId] = [];
      modelSet[keyId].push(modelId);
    }
  }

  const projectFilter = projectScopeFilter(getProjectScope(permission));
  const connectionFilter = permissionListFilter(
    permission[CONNECTION_SCOPE_KEY] ?? [],
  );

  return {
    role: { id: role.id, slug: role.role, label: role.label },
    allowAllStaticPermissions: hasAllStaticPerms,
    staticPermissions: staticPerms,
    toolSet,
    allowAllModels: hasAllModels,
    modelSet,
    allowAllProjects: projectFilter.kind !== "only",
    projectSet: projectFilter.kind === "only" ? projectFilter.names : [],
    projectExceptions:
      projectFilter.kind === "except" ? projectFilter.names : [],
    allowAllConnections: connectionFilter.kind !== "only",
    connectionExceptions:
      connectionFilter.kind === "except" ? connectionFilter.names : [],
    memberIds: members
      .filter((m) => rolesOf(m.role).includes(role.role))
      .map((m) => m.id),
  };
}

function buildPermission(
  data: RoleFormData,
  connections: ConnectionEntity[],
): Record<string, string[]> {
  const permission: Record<string, string[]> = {};
  if (data.allowAllStaticPermissions) {
    permission["self"] = ["*"];
  } else if (data.staticPermissions.length > 0) {
    // Basic-usage tools are granted at runtime by AccessControl, so they are
    // intentionally NOT persisted here — only the role's explicit grants are.
    permission["self"] = data.staticPermissions;
  }
  for (const [connectionId, tools] of Object.entries(data.toolSet)) {
    if (tools.length > 0) {
      const conn = connections.find((c) => c.id === connectionId);
      const allTools = conn?.tools?.map((t) => t.name) ?? [];
      permission[connectionId] =
        allTools.length > 0 && allTools.every((t) => tools.includes(t))
          ? ["*"]
          : tools;
    }
  }
  if (data.allowAllModels) {
    permission["models"] = ["*:*"];
  } else {
    const modelEntries: string[] = [];
    for (const [keyId, models] of Object.entries(data.modelSet)) {
      for (const modelId of models) {
        modelEntries.push(`${keyId}:${modelId}`);
      }
    }
    if (modelEntries.length > 0) permission["models"] = modelEntries;
  }
  // Omit key = all projects; present = scoped (project-scope.ts).
  if (!data.allowAllProjects) {
    permission[PROJECT_SCOPE_KEY] = data.projectSet;
  } else if (data.projectExceptions.length > 0) {
    permission[PROJECT_SCOPE_KEY] = listFromFilter({
      kind: "except",
      names: data.projectExceptions,
    });
  }
  if (data.allowAllConnections) {
    permission[CONNECTION_SCOPE_KEY] = [
      PERMISSION_WILDCARD,
      ...data.connectionExceptions.map(denyEntry),
    ];
  }
  return permission;
}

function getInitialFormValues(
  target: RoleEditorTarget,
  members: MemberLike[],
  connections: ConnectionEntity[],
): RoleFormData {
  if (target.kind === "builtin") {
    return loadBuiltinRoleIntoForm(
      target.role,
      members,
      undefined,
      connections,
    );
  }
  if (target.kind === "custom") {
    return convertRoleToFormData(target.role, members, connections);
  }
  return {
    role: { id: undefined, slug: undefined, label: "" },
    allowAllStaticPermissions: false,
    staticPermissions: [],
    toolSet: {},
    allowAllModels: true,
    modelSet: {},
    allowAllProjects: true,
    projectSet: [],
    projectExceptions: [],
    allowAllConnections: false,
    connectionExceptions: [],
    memberIds: [],
  };
}

// ============================================================================
// Role Detail Page
// ============================================================================

function MembersAddButton({
  readOnly,
  readOnlyMessage = undefined,
  onOpen,
}: {
  readOnly: boolean;
  readOnlyMessage?: string;
  onOpen: () => void;
}) {
  const t = useT();
  const displayReadOnlyMessage =
    readOnlyMessage ??
    t("settings.orgRoleDetail.ownerMembershipCannotBeChanged");

  if (readOnly) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <div>
              <Button variant="outline" size="sm" disabled>
                <Plus size={16} />
                {t("settings.orgRoleDetail.addMember")}
              </Button>
            </div>
          </TooltipTrigger>
          <TooltipContent>
            <p>{displayReadOnlyMessage}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }
  return (
    <Button variant="outline" size="sm" onClick={onOpen}>
      <Plus size={16} />
      {t("settings.orgRoleDetail.addMember")}
    </Button>
  );
}

interface RoleDetailPageProps {
  target: RoleEditorTarget;
  onBack: () => void;
  onSaved: (id: string | undefined) => void;
}

export function RoleDetailPage(props: RoleDetailPageProps) {
  const { locator } = useProjectContext();
  const orgAuth = useOrgAuthClient();
  const connections = useConnections();

  const { data: membersData, isPending: membersPending } = useQuery({
    queryKey: KEYS.members(locator),
    queryFn: () => orgAuth.organization.listMembers(),
  });

  if (membersPending || !connections) {
    return (
      <Page>
        <div className="flex items-center justify-center h-full">
          <Spinner className="size-8 text-muted-foreground" />
        </div>
      </Page>
    );
  }

  const members: MemberLike[] = membersData?.data?.members ?? [];
  return (
    <RoleDetailPageInner
      {...props}
      members={members}
      connections={connections}
    />
  );
}

function RoleDetailPageInner({
  target,
  onBack,
  onSaved,
  members,
  connections,
}: RoleDetailPageProps & {
  members: MemberLike[];
  connections: ConnectionEntity[];
}) {
  const t = useT();
  const { locator } = useProjectContext();
  const orgAuth = useOrgAuthClient();
  const studio = useStudioTools();
  const queryClient = useQueryClient();

  const isBuiltin = target.kind === "builtin";
  const isOwnerBuiltin = target.kind === "builtin" && target.role === "owner";
  const isNew = target.kind === "new";

  const [activeTab, setActiveTab] = useState<
    "mcp" | "org" | "models" | "projects" | "members"
  >(isBuiltin ? "org" : "mcp");

  const form = useForm<RoleFormData>({
    resolver: zodResolver(roleFormSchema),
    defaultValues: getInitialFormValues(target, members, connections),
  });

  const isFormValid = form.formState.isValid;
  const isFormDirty = form.formState.isDirty;

  const saveMutation = useMutation({
    mutationFn: async (formData: RoleFormData) => {
      const permission = buildPermission(formData, connections);
      const roleSlug =
        formData.role.slug || roleNameFromLabel(formData.role.label);
      const isBuiltinSave =
        (formData.role.slug === "owner" ||
          formData.role.slug === "admin" ||
          formData.role.slug === "user") &&
        !formData.role.id;

      const syncMembers = async (currentSlug: string, lookupSlug?: string) => {
        const currentIds = members
          .filter((m) => rolesOf(m.role).includes(lookupSlug ?? currentSlug))
          .map((m) => m.id);
        // Setting a role replaces all of a member's roles: leave a bot's alone.
        const botIds = new Set(
          members.filter((m) => hasBotRole(m.role)).map((m) => m.id),
        );
        const toAdd = formData.memberIds.filter(
          (id) => !currentIds.includes(id) && !botIds.has(id),
        );
        const toRemove = currentIds.filter(
          (id: string) => !formData.memberIds.includes(id) && !botIds.has(id),
        );
        for (const memberId of toAdd) {
          const r = await orgAuth.organization.updateMemberRole({
            memberId,
            role: [currentSlug],
          });
          if (r?.error)
            throw new Error(
              r.error.message ?? t("settings.orgRoleDetail.somethingWentWrong"),
            );
        }
        for (const memberId of toRemove) {
          const r = await orgAuth.organization.updateMemberRole({
            memberId,
            role: ["user"],
          });
          if (r?.error)
            throw new Error(
              r.error.message ?? t("settings.orgRoleDetail.somethingWentWrong"),
            );
        }
      };

      if (isBuiltinSave) {
        await syncMembers(formData.role.slug!);
        return formData;
      } else if (formData.role.id) {
        const oldSlug = formData.role.slug!;
        // An older name outside the role-name pattern is kept until the
        // label itself changes.
        const typedSlug = roleNameFromLabel(formData.role.label);
        const newSlug =
          typedSlug && typedSlug !== roleNameFromLabel(oldSlug)
            ? typedSlug
            : oldSlug;
        const slugChanged = newSlug !== oldSlug;
        // Better Auth's updateRole refuses resources outside its static
        // statement (connections, models, projects); the tool takes them.
        const updated = await studio.call("ORGANIZATION_ROLE_UPDATE", {
          role: oldSlug,
          permission,
          ...(slugChanged ? { rename_to: newSlug } : {}),
        });
        if (updated.removed_unknown_tools.length > 0) {
          toast.warning(
            t("settings.orgRoleDetail.removedUnknownTools", {
              tools: updated.removed_unknown_tools.join(", "),
            }),
          );
        }
        await syncMembers(
          slugChanged ? newSlug : oldSlug,
          slugChanged ? oldSlug : undefined,
        );
        return slugChanged
          ? { ...formData, role: { ...formData.role, slug: newSlug } }
          : formData;
      } else {
        const created = await studio.call("ORGANIZATION_ROLE_CREATE", {
          role: roleSlug,
          permission,
        });
        for (const memberId of formData.memberIds) {
          const mr = await orgAuth.organization.updateMemberRole({
            memberId,
            role: [created.role.role],
          });
          if (mr?.error) throw new Error(mr.error.message);
        }
        return {
          ...formData,
          role: {
            ...formData.role,
            id: created.role.id,
            slug: created.role.role,
          },
        };
      }
    },
    onSuccess: (data, variables) => {
      queryClient.invalidateQueries({ queryKey: KEYS.members(locator) });
      queryClient.invalidateQueries({
        queryKey: KEYS.organizationRoles(locator),
      });
      const wasNew = !variables.role.id && !variables.role.slug;
      const wasOwnerBuiltin =
        variables.role.slug === "owner" && !variables.role.id;
      track(
        wasOwnerBuiltin
          ? "role_members_updated"
          : wasNew
            ? "role_created"
            : "role_updated",
        { role_slug: variables.role.slug ?? null },
      );
      toast.success(
        wasOwnerBuiltin
          ? t("settings.orgRoleDetail.membersUpdatedSuccessfully")
          : wasNew
            ? t("settings.orgRoleDetail.roleCreatedSuccessfully")
            : t("settings.orgRoleDetail.roleUpdatedSuccessfully"),
      );
      form.reset(data);
      onSaved(data.role.id);
    },
    onError: (error) => {
      toast.error(
        error instanceof Error
          ? error.message
          : t("settings.orgRoleDetail.failedToSaveRole"),
      );
    },
  });

  const handleSubmit = form.handleSubmit((data) => {
    if (!data.role.label.trim()) {
      toast.error(t("settings.orgRoleDetail.roleNameIsRequired"));
      form.setFocus("role.label");
      return;
    }
    saveMutation.mutate(data);
  });

  const showSaveActions = !isOwnerBuiltin;

  const roleName =
    target.kind === "builtin"
      ? target.role.charAt(0).toUpperCase() + target.role.slice(1)
      : target.kind === "custom"
        ? target.role.label
        : "";

  const tabs = [
    ...(!isOwnerBuiltin
      ? [
          {
            id: "mcp" as const,
            label: t("settings.orgRoleDetail.mcpPermissions"),
            icon: ZapSquare,
          },
        ]
      : []),
    {
      id: "org" as const,
      label: t("settings.orgRoleDetail.organizationPermissions"),
      icon: Building02,
    },
    {
      id: "models" as const,
      label: t("settings.orgRoleDetail.models"),
      icon: CpuChip01,
    },
    {
      id: "projects" as const,
      label: t("settings.orgRoleDetail.projects"),
      icon: Folder,
    },
    {
      id: "members" as const,
      label: t("settings.orgRoleDetail.members"),
      icon: Users03,
    },
  ];

  const [searchQuery, setSearchQuery] = useState("");
  const [addMemberDialogOpen, setAddMemberDialogOpen] = useState(false);

  const handleTabChange = (tab: typeof activeTab) => {
    setActiveTab(tab);
    setSearchQuery("");
  };

  const searchPlaceholders: Record<string, string> = {
    mcp: t("settings.orgRoleDetail.searchMcpServers"),
    org: t("settings.orgRoleDetail.searchPermissions"),
    models: t("settings.orgRoleDetail.searchModels"),
    projects: t("settings.orgRoleDetail.searchProjects"),
    members: t("settings.orgRoleDetail.searchMembers"),
  };

  return (
    <Page>
      <Page.Content
        className={cn(
          "flex flex-col",
          activeTab !== "org" && "overflow-hidden",
        )}
      >
        <div className="shrink-0 mx-auto w-full max-w-[1200px] px-4 md:px-10 pt-8 md:pt-12 pb-4">
          <div className="flex flex-col gap-5">
            <Page.Title
              actions={
                showSaveActions && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={onBack}
                      disabled={saveMutation.isPending}
                    >
                      {t("settings.orgRoleDetail.cancel")}
                    </Button>
                    <Button
                      size="sm"
                      onClick={handleSubmit}
                      disabled={
                        saveMutation.isPending || !isFormValid || !isFormDirty
                      }
                    >
                      {saveMutation.isPending
                        ? t("settings.orgRoleDetail.saving")
                        : isNew
                          ? t("settings.orgRoleDetail.createRole")
                          : t("settings.orgRoleDetail.saveChanges")}
                    </Button>
                  </>
                )
              }
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={cn(
                    "size-2.5 rounded-full shrink-0",
                    target.kind === "builtin"
                      ? getRoleDotColor(target.role, true)
                      : getRoleColor(form.watch("role.label")),
                  )}
                />
                {isOwnerBuiltin && (
                  <Lock01
                    size={16}
                    className="text-muted-foreground shrink-0"
                  />
                )}
                {isNew || target.kind === "custom" ? (
                  <input
                    {...form.register("role.label")}
                    placeholder={t("settings.orgRoleDetail.roleName")}
                    className="leading-tight text-foreground bg-transparent border-none outline-none px-1 -mx-1 rounded hover:bg-input/25 focus:bg-input/25 transition-colors w-64 placeholder:text-muted-foreground/50"
                    autoFocus={isNew}
                  />
                ) : (
                  <span className="truncate">{roleName}</span>
                )}
              </div>
            </Page.Title>

            <>
              <Panel.Toolbar.Left.Portal>
                <Page.Tabs>
                  {tabs.map((tab) => (
                    <Page.Tab
                      key={tab.id}
                      active={activeTab === tab.id}
                      onClick={() => handleTabChange(tab.id)}
                    >
                      {tab.label}
                    </Page.Tab>
                  ))}
                </Page.Tabs>
              </Panel.Toolbar.Left.Portal>
            </>
            <div className="flex items-center justify-between gap-3">
              <SearchInput
                value={searchQuery}
                onChange={setSearchQuery}
                placeholder={searchPlaceholders[activeTab] ?? "Search..."}
                className="w-full md:w-[375px]"
              />
              {activeTab === "members" && (
                <MembersAddButton
                  readOnly={
                    target.kind === "builtin" && target.role === "owner"
                  }
                  onOpen={() => setAddMemberDialogOpen(true)}
                />
              )}
            </div>
          </div>
        </div>

        <div
          className={cn(
            "mx-auto w-full max-w-[1200px] px-4 md:px-10 pb-6",
            activeTab !== "org" && "flex-1 min-h-0",
          )}
        >
          <div
            className={cn(
              activeTab !== "org" && "h-full overflow-hidden",
              activeTab !== "models" &&
                activeTab !== "projects" &&
                activeTab !== "org" &&
                "border border-border rounded-xl bg-card",
            )}
          >
            {activeTab === "mcp" && !isOwnerBuiltin && (
              <Suspense
                fallback={
                  <div className="flex items-center justify-center h-full">
                    <Spinner className="size-6 text-muted-foreground" />
                  </div>
                }
              >
                <ConnectionsPermissionsTab
                  allowAllConnections={form.watch("allowAllConnections")}
                  connectionExceptions={form.watch("connectionExceptions")}
                  onAllowAllChange={(v) => {
                    form.setValue("allowAllConnections", v, {
                      shouldDirty: true,
                    });
                    form.setValue("connectionExceptions", [], {
                      shouldDirty: true,
                    });
                  }}
                  onConnectionExceptionsChange={(v) =>
                    form.setValue("connectionExceptions", v, {
                      shouldDirty: true,
                    })
                  }
                  readOnly={target.kind === "builtin"}
                  searchQuery={searchQuery}
                >
                  <ToolSetSelector
                    toolSet={form.watch("toolSet")}
                    onToolSetChange={(newToolSet) =>
                      form.setValue("toolSet", newToolSet, {
                        shouldDirty: true,
                      })
                    }
                    searchQuery={searchQuery}
                  />
                </ConnectionsPermissionsTab>
              </Suspense>
            )}
            {activeTab === "org" && (
              <OrgPermissionsTab
                allowAllStaticPermissions={form.watch(
                  "allowAllStaticPermissions",
                )}
                staticPermissions={form.watch("staticPermissions")}
                onAllowAllChange={(v) =>
                  form.setValue("allowAllStaticPermissions", v, {
                    shouldDirty: true,
                  })
                }
                onPermissionsChange={(v) =>
                  form.setValue("staticPermissions", v, { shouldDirty: true })
                }
                readOnly={isOwnerBuiltin}
                searchQuery={searchQuery}
              />
            )}
            {activeTab === "models" && (
              <ModelsPermissionsTab
                allowAllModels={form.watch("allowAllModels")}
                modelSet={form.watch("modelSet")}
                onAllowAllChange={(v) =>
                  form.setValue("allowAllModels", v, { shouldDirty: true })
                }
                onModelSetChange={(v) =>
                  form.setValue("modelSet", v, { shouldDirty: true })
                }
                readOnly={isOwnerBuiltin}
                searchQuery={searchQuery}
              />
            )}
            {activeTab === "projects" && (
              <ProjectsPermissionsTab
                allowAllProjects={form.watch("allowAllProjects")}
                projectSet={form.watch("projectSet")}
                projectExceptions={form.watch("projectExceptions")}
                onAllowAllChange={(v) =>
                  form.setValue("allowAllProjects", v, { shouldDirty: true })
                }
                onProjectSetChange={(v) =>
                  form.setValue("projectSet", v, { shouldDirty: true })
                }
                onProjectExceptionsChange={(v) =>
                  form.setValue("projectExceptions", v, { shouldDirty: true })
                }
                readOnly={isOwnerBuiltin}
                searchQuery={searchQuery}
              />
            )}
            {activeTab === "members" && (
              <MembersTab
                memberIds={form.watch("memberIds")}
                onMemberIdsChange={(v) =>
                  form.setValue("memberIds", v, { shouldDirty: true })
                }
                readOnly={
                  target.kind === "builtin" &&
                  (target.role === "owner" || target.role === "user")
                }
                readOnlyMessage={
                  target.kind === "builtin" && target.role === "user"
                    ? t("settings.orgRoleDetail.userIsDefaultRoleMessage")
                    : t("settings.orgRoleDetail.ownerMembershipCannotBeChanged")
                }
                searchQuery={searchQuery}
                addMemberDialogOpen={addMemberDialogOpen}
                onAddMemberDialogOpenChange={setAddMemberDialogOpen}
              />
            )}
          </div>
        </div>
      </Page.Content>
    </Page>
  );
}

export function getTargetKey(target: RoleEditorTarget): string {
  if (target.kind === "builtin") return `builtin-${target.role}`;
  if (target.kind === "custom") return `custom-${target.role.id}`;
  return "new";
}
