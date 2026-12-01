/**
 * Permission requests in Settings: ask for permissions by hand (the same
 * request an agent makes with PERMISSION_REQUEST_CREATE) and get the link to
 * send, see the requests waiting for you, and follow your own.
 */
import { useState } from "react";
import { Clock, Key01, Plus, Shield01 } from "@untitledui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@decocms/ui/components/badge.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@decocms/ui/components/dialog.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import {
  RadioGroup,
  RadioGroupItem,
} from "@decocms/ui/components/radio-group.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@decocms/ui/components/select.tsx";
import { toast } from "@decocms/ui/components/sonner.tsx";
import { Textarea } from "@decocms/ui/components/textarea.tsx";
import type { StudioToolIO } from "@decocms/shared/tools/tool-io";
import { CopySnippet } from "@/components/connect/copy-snippet.tsx";
import { SettingsGroupPage } from "@/components/settings/settings-group-page";
import {
  SettingsCard,
  SettingsCardItem,
  SettingsSection,
} from "@/components/settings/settings-section";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import {
  SELF_MCP_ALIAS_ID,
  useMCPClient,
  useMCPToolsListQuery,
  useProjectContext,
} from "@/sdk";
import { countTools } from "./api-key-access";
import { ApiKeyToolPicker } from "./api-key-tool-picker";

type Request =
  StudioToolIO["PERMISSION_REQUEST_LIST"]["output"]["requests"][number];
type Kind = "temporary_grant" | "role_grant";

const DURATIONS = [
  { minutes: 30, label: "settings.permissionRequests.duration.30" },
  { minutes: 60, label: "settings.permissionRequests.duration.60" },
  { minutes: 24 * 60, label: "settings.permissionRequests.duration.1440" },
  { minutes: 7 * 24 * 60, label: "settings.permissionRequests.duration.10080" },
] as const;

function linkOf(orgSlug: string, id: string) {
  return `/permission-request/${encodeURIComponent(orgSlug)}/${encodeURIComponent(id)}`;
}

function StatusBadge({ status }: { status: Request["status"] }) {
  const t = useT();
  const variant =
    status === "approved"
      ? "default"
      : status === "pending"
        ? "secondary"
        : "outline";
  return (
    <Badge variant={variant}>
      {t(`settings.permissionRequests.status.${status}`)}
    </Badge>
  );
}

function durationLabel(
  t: ReturnType<typeof useT>,
  seconds: number | null,
): string {
  const minutes = Math.round((seconds ?? 3600) / 60);
  const match = DURATIONS.find((d) => d.minutes === minutes);
  return match
    ? t(match.label)
    : t("settings.permissionRequests.durationMinutes", {
        count: String(minutes),
      });
}

/** The kind, so a time-boxed key never reads like a permanent role change. */
function KindBadge({ request }: { request: Request }) {
  const t = useT();
  return request.kind === "temporary_grant" ? (
    <Badge variant="secondary" className="gap-1">
      <Clock size={12} />
      {t("settings.permissionRequests.badgeTemporary", {
        duration: durationLabel(t, request.duration_seconds),
      })}
    </Badge>
  ) : (
    <Badge
      variant="outline"
      className="gap-1 border-warning/40 bg-warning/10 text-warning"
    >
      <Shield01 size={12} />
      {t("settings.permissionRequests.badgeRole", {
        role: request.target_role ?? "",
      })}
    </Badge>
  );
}

function RequestRow({
  request,
  orgSlug,
  showRequester,
}: {
  request: Request;
  orgSlug: string;
  showRequester: boolean;
}) {
  const t = useT();
  const name =
    request.requester.name ?? request.requester.email ?? request.requester.id;
  const tools = countTools(request.permissions);
  return (
    <SettingsCardItem
      icon={
        request.kind === "temporary_grant" ? (
          <Clock size={16} />
        ) : (
          <Shield01 size={16} className="text-warning" />
        )
      }
      title={
        showRequester
          ? tools === 1
            ? t("settings.permissionRequests.rowTitleFromOne", { name })
            : t("settings.permissionRequests.rowTitleFrom", {
                name,
                count: String(tools),
              })
          : tools === 1
            ? t("settings.permissionRequests.rowTitleOne")
            : t("settings.permissionRequests.rowTitle", {
                count: String(tools),
              })
      }
      description={request.reason}
      action={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <KindBadge request={request} />
          <StatusBadge status={request.status} />
          <Button variant="outline" size="sm" asChild>
            <a href={linkOf(orgSlug, request.id)}>
              {t("settings.permissionRequests.open")}
            </a>
          </Button>
        </div>
      }
    />
  );
}

function NewRequestDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const client = useMCPClient({
    connectionId: SELF_MCP_ALIAS_ID,
    orgId: org.id,
    orgSlug: org.slug,
  });
  const toolsQuery = useMCPToolsListQuery({ client });
  const studioTools = [...(toolsQuery.data?.tools ?? [])].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const [kind, setKind] = useState<Kind>("temporary_grant");
  const [toolSet, setToolSet] = useState<Record<string, string[]>>({});
  const [reason, setReason] = useState("");
  const [minutes, setMinutes] = useState<number>(60);
  const [link, setLink] = useState<string | null>(null);

  const permissions = Object.fromEntries(
    Object.entries(toolSet).filter(([, tools]) => tools.length > 0),
  );
  const canSubmit = countTools(permissions) > 0 && reason.trim().length > 0;

  const reset = () => {
    setKind("temporary_grant");
    setToolSet({});
    setReason("");
    setMinutes(60);
    setLink(null);
  };

  const create = useMutation({
    mutationFn: () =>
      studio.call("PERMISSION_REQUEST_CREATE", {
        kind,
        permissions,
        reason: reason.trim(),
        ...(kind === "temporary_grant" ? { duration_minutes: minutes } : {}),
      }),
    onSuccess: async (data) => {
      setLink(data.url);
      await queryClient.invalidateQueries({
        queryKey: KEYS.permissionRequestList(org.id, "mine"),
      });
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("settings.permissionRequests.newTitle")}</DialogTitle>
          <DialogDescription>
            {t("settings.permissionRequests.newDescription")}
          </DialogDescription>
        </DialogHeader>

        {link ? (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              {t("settings.permissionRequests.linkReady")}
            </p>
            <CopySnippet
              label={t("settings.permissionRequests.linkLabel")}
              code={link}
            />
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>{t("settings.permissionRequests.kindLabel")}</Label>
              <RadioGroup
                value={kind}
                onValueChange={(value) => setKind(value as Kind)}
                className="gap-2"
              >
                {(["temporary_grant", "role_grant"] as const).map((k) => (
                  <label
                    key={k}
                    htmlFor={`prq-kind-${k}`}
                    className="flex cursor-pointer items-start gap-2 rounded-md border border-border p-3"
                  >
                    <RadioGroupItem
                      id={`prq-kind-${k}`}
                      value={k}
                      className="mt-0.5"
                    />
                    <span className="space-y-0.5">
                      <span className="block text-sm font-medium">
                        {t(`settings.permissionRequests.kind.${k}`)}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {t(`settings.permissionRequests.kindHint.${k}`)}
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            </div>

            <div className="space-y-2">
              <Label>{t("settings.permissionRequests.toolsLabel")}</Label>
              {toolsQuery.isSuccess ? (
                <ApiKeyToolPicker
                  studioTools={studioTools}
                  toolSet={toolSet}
                  onChange={setToolSet}
                />
              ) : (
                <p className="text-xs text-muted-foreground">
                  {toolsQuery.isError
                    ? t("settings.apiKeys.toolsLoadFailed")
                    : t("common.loading")}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="prq-reason">
                {t("settings.permissionRequests.reasonLabel")}
              </Label>
              <Textarea
                id="prq-reason"
                value={reason}
                maxLength={1000}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t("settings.permissionRequests.reasonPlaceholder")}
              />
            </div>

            {kind === "temporary_grant" && (
              <div className="space-y-2">
                <Label htmlFor="prq-duration">
                  {t("settings.permissionRequests.durationLabel")}
                </Label>
                <Select
                  value={String(minutes)}
                  onValueChange={(value) => setMinutes(Number(value))}
                >
                  <SelectTrigger id="prq-duration">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {DURATIONS.map((d) => (
                      <SelectItem key={d.minutes} value={String(d.minutes)}>
                        {t(d.label)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          {link ? (
            <Button onClick={() => onOpenChange(false)}>
              {t("settings.permissionRequests.done")}
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                {t("settings.permissionRequests.cancel")}
              </Button>
              <Button
                disabled={!canSubmit || create.isPending}
                onClick={() => create.mutate()}
              >
                {create.isPending
                  ? t("settings.permissionRequests.creating")
                  : t("settings.permissionRequests.create")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PermissionRequestsSection() {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const { data: session } = authClient.useSession();
  const [creating, setCreating] = useState(false);

  const toDecide = useQuery({
    queryKey: KEYS.permissionRequestList(org.id, "to_decide"),
    queryFn: () =>
      studio.call("PERMISSION_REQUEST_LIST", { scope: "to_decide", limit: 20 }),
    enabled: Boolean(session?.user.id),
  });
  const mine = useQuery({
    queryKey: KEYS.permissionRequestList(org.id, "mine"),
    queryFn: () =>
      studio.call("PERMISSION_REQUEST_LIST", { scope: "mine", limit: 20 }),
    enabled: Boolean(session?.user.id),
  });

  const [filter, setFilter] = useState<"all" | Kind>("all");
  const pick = (list: Request[]) =>
    filter === "all" ? list : list.filter((r) => r.kind === filter);
  const waiting = pick(toDecide.data?.requests ?? []);
  const own = pick(mine.data?.requests ?? []);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap gap-2 px-4">
        {(["all", "temporary_grant", "role_grant"] as const).map((f) => (
          <Button
            key={f}
            size="sm"
            variant={filter === f ? "default" : "outline"}
            onClick={() => setFilter(f)}
          >
            {f === "temporary_grant" && <Clock size={14} />}
            {f === "role_grant" && <Shield01 size={14} />}
            {t(`settings.permissionRequests.filter.${f}`)}
          </Button>
        ))}
      </div>
      <SettingsSection
        title={t("settings.permissionRequests.title")}
        description={t("settings.permissionRequests.description")}
        actions={
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus size={14} />
            {t("settings.permissionRequests.new")}
          </Button>
        }
      >
        <SettingsCard>
          {waiting.length === 0 ? (
            <SettingsCardItem
              icon={<Key01 size={16} />}
              title={t("settings.permissionRequests.waitingTitle")}
              description={
                toDecide.isPending
                  ? t("common.loading")
                  : t("settings.permissionRequests.waitingEmpty")
              }
            />
          ) : (
            waiting.map((r) => (
              <RequestRow
                key={r.id}
                request={r}
                orgSlug={org.slug}
                showRequester
              />
            ))
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.permissionRequests.mineTitle")}>
        <SettingsCard>
          {own.length === 0 ? (
            <SettingsCardItem
              icon={<Key01 size={16} />}
              title={t("settings.permissionRequests.mineTitle")}
              description={
                mine.isPending
                  ? t("common.loading")
                  : t("settings.permissionRequests.mineEmpty")
              }
            />
          ) : (
            own.map((r) => (
              <RequestRow
                key={r.id}
                request={r}
                orgSlug={org.slug}
                showRequester={false}
              />
            ))
          )}
        </SettingsCard>
      </SettingsSection>

      <NewRequestDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}

export function OrgPermissionRequestsPage() {
  return (
    <SettingsGroupPage group="members">
      <PermissionRequestsSection />
    </SettingsGroupPage>
  );
}
