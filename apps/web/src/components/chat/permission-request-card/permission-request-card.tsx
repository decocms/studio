/**
 * A permission request link in an assistant message, shown as what it asks
 * for, where it stands and, for someone who may decide, Approve / Deny. Any
 * request the viewer can't load keeps the plain link.
 *
 * Rendered inside a markdown paragraph, so it is built from inline elements
 * laid out as blocks.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import {
  CMS_PERMISSIONS,
  MANAGEMENT_TOOLS,
} from "@decocms/shared/tools/registry-metadata";
import { Clock, LinkExternal01, Shield01 } from "@untitledui/icons";
import type { ReactNode } from "react";
import {
  usePermissionDuration,
  usePermissionRequest,
} from "@/hooks/use-permission-request";
import type { TranslationKey } from "@/i18n/use-t.ts";
import { useT } from "@/i18n/use-t.ts";
import { useConnectionNonBlocking } from "@/sdk/hooks/use-connection";
import { useProjectContextOptional } from "@/sdk/context/project-context";

const CMS_LABELS: Record<string, TranslationKey> = {
  [CMS_PERMISSIONS.read]: "chat.permissionRequestCard.cms.read",
  [CMS_PERMISSIONS.write]: "chat.permissionRequestCard.cms.write",
  [CMS_PERMISSIONS.publish]: "chat.permissionRequestCard.cms.publish",
  [CMS_PERMISSIONS.issueSiteToken]:
    "chat.permissionRequestCard.cms.issueSiteToken",
};

const TOOL_DESCRIPTIONS = new Map<string, string>(
  MANAGEMENT_TOOLS.map((tool) => [tool.name, tool.description]),
);

type Status = "pending" | "approved" | "claimed" | "denied" | "expired";

const STATUS_CLASS: Record<Status, string> = {
  pending: "bg-warning/15 text-warning",
  approved: "bg-success/15 text-success",
  claimed: "bg-success/15 text-success",
  denied: "bg-destructive/10 text-destructive",
  expired: "bg-muted text-muted-foreground",
};

const STATUS_LABEL: Record<Status, TranslationKey> = {
  pending: "chat.permissionRequestCard.status.pending",
  approved: "chat.permissionRequestCard.status.approved",
  claimed: "chat.permissionRequestCard.status.claimed",
  denied: "chat.permissionRequestCard.status.denied",
  expired: "chat.permissionRequestCard.status.expired",
};

function ConnectionName({ id }: { id: string }) {
  const connection = useConnectionNonBlocking(id);
  return <>{connection?.title || id}</>;
}

function CardSkeleton() {
  const t = useT();
  return (
    <span
      role="status"
      aria-label={t("chat.permissionRequestCard.loading")}
      className="my-2 flex w-full max-w-md flex-col gap-2 rounded-lg border border-border bg-card p-3"
    >
      <span className="block h-4 w-1/3 animate-pulse rounded bg-muted" />
      <span className="block h-3 w-2/3 animate-pulse rounded bg-muted" />
      <span className="block h-3 w-1/2 animate-pulse rounded bg-muted" />
      <span className="block h-8 w-40 animate-pulse rounded bg-muted" />
    </span>
  );
}

function Label({ children }: { children: ReactNode }) {
  return (
    <span className="block text-xs font-medium uppercase tracking-wide text-muted-foreground">
      {children}
    </span>
  );
}

export function PermissionRequestCard({
  org,
  id,
  href,
  fallback,
}: {
  org: string;
  id: string;
  href: string;
  /** The plain link, shown whenever the request can't be loaded. */
  fallback: ReactNode;
}) {
  const t = useT();
  const duration = usePermissionDuration();
  const project = useProjectContextOptional();
  const { session, user, request, decide } = usePermissionRequest(org, id);

  if (session.isPending || (user && request.isPending)) {
    return <CardSkeleton />;
  }
  if (!user || !request.data) return <>{fallback}</>;

  const { request: r, can_decide } = request.data;
  const temporary = r.kind === "temporary_grant";
  const status: Status =
    r.status === "approved" && r.granted_key?.claimed ? "claimed" : r.status;
  const sameOrg = project?.org.slug === org;
  const connection = (resource: string) =>
    sameOrg ? <ConnectionName id={resource} /> : resource;
  const scope = (tool: string) => {
    const key = CMS_LABELS[tool];
    const label = key ? t(key) : TOOL_DESCRIPTIONS.get(tool);
    return label
      ? t("chat.permissionRequestCard.scope", { label, name: tool })
      : tool;
  };

  return (
    <span
      data-testid="permission-request-card"
      className="my-2 flex w-full max-w-md flex-col gap-3 rounded-lg border border-border bg-card p-3 text-left not-italic"
    >
      <span className="flex items-start justify-between gap-2">
        <span className="flex items-center gap-2">
          {temporary ? (
            <Clock className="size-4 shrink-0 text-primary" />
          ) : (
            <Shield01 className="size-4 shrink-0 text-warning" />
          )}
          <span className="flex flex-col">
            <span className="text-sm font-medium text-foreground">
              {t("chat.permissionRequestCard.title")}
            </span>
            <span className="text-xs text-muted-foreground">
              {temporary
                ? t("chat.permissionRequestCard.temporary", {
                    duration: duration(r.duration_seconds ?? 3600),
                  })
                : t("chat.permissionRequestCard.role", {
                    role: r.target_role ?? "",
                  })}
            </span>
          </span>
        </span>
        <span
          data-testid="permission-request-status"
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-xs font-medium",
            STATUS_CLASS[status],
          )}
        >
          {t(STATUS_LABEL[status])}
        </span>
      </span>

      <span className="flex flex-col gap-1">
        <Label>{t("chat.permissionRequestCard.requested")}</Label>
        {Object.entries(r.permissions).map(([resource, tools]) => (
          <span key={resource} className="flex flex-col gap-0.5 text-sm">
            {tools.includes("*") && resource !== "self" ? (
              // TODO(i18n): rich text
              <span>
                {t("chat.permissionRequestCard.allToolsOf")}{" "}
                {connection(resource)}
              </span>
            ) : (
              <>
                <span className="text-xs text-muted-foreground">
                  {resource === "self"
                    ? t("chat.permissionRequestCard.studioTools")
                    : connection(resource)}
                </span>
                {tools.map((tool) => (
                  <span key={tool} className="break-all">
                    {scope(tool)}
                  </span>
                ))}
              </>
            )}
          </span>
        ))}
      </span>

      <span className="flex flex-col gap-1">
        <Label>{t("chat.permissionRequestCard.reason")}</Label>
        <span className="whitespace-pre-wrap text-sm text-foreground">
          {r.reason}
        </span>
      </span>

      {r.status === "pending" && can_decide && (
        <span className="flex flex-wrap gap-2">
          <Button
            size="sm"
            onClick={() => decide.mutate("approve")}
            disabled={decide.isPending}
          >
            {decide.isPending
              ? t("chat.permissionRequestCard.deciding")
              : t("chat.permissionRequestCard.approve")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => decide.mutate("deny")}
            disabled={decide.isPending}
          >
            {t("chat.permissionRequestCard.deny")}
          </Button>
        </span>
      )}
      {r.status === "pending" && !can_decide && (
        <span className="text-xs text-muted-foreground">
          {t("chat.permissionRequestCard.waiting")}
        </span>
      )}
      {decide.isError && (
        <span role="alert" className="text-xs text-destructive">
          {t("chat.permissionRequestCard.decideError", {
            error: decide.error.message,
          })}
        </span>
      )}

      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground hover:underline"
      >
        {t("chat.permissionRequestCard.openDetails")}
        <LinkExternal01 className="size-3" />
      </a>
    </span>
  );
}
