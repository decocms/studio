/**
 * A bot (or any member) asked for permissions it lacks and sent this link.
 * The person sees who asks, for what, why and for how long, and approves or
 * denies, signed in. Opening the page decides nothing.
 *
 * A link the WhatsApp number sent a founder has a channel claim (`?claim=`):
 * as on a connect link, one tap signs the browser in as the number's user,
 * or the person takes the org over (`ConnectOrgGate`). That comes before
 * the request, which still needs its own tap.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useState } from "react";
import {
  AlertTriangle,
  Clock,
  Key01,
  LinkBroken01,
  Shield01,
} from "@untitledui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { toast } from "sonner";
import { AccessScreenLayout } from "@/components/access-screen-layout";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { KEYS } from "@/lib/query-keys";
import { callStudioTool, StudioToolError } from "@/lib/studio-tools";
import { ConnectOrgGate } from "./connect/connect-link";

const ROUTE = "/permission-request/$org/$id";

function CenteredSpinner() {
  const t = useT();
  return (
    <div className="flex min-h-dvh w-full items-center justify-center">
      <Spinner
        className="size-5 text-muted-foreground"
        label={t("common.loading")}
      />
    </div>
  );
}

function Unavailable({ notMember }: { notMember: boolean }) {
  const t = useT();
  return (
    <AccessScreenLayout>
      <div className="rounded-full bg-muted p-3">
        <LinkBroken01 className="h-6 w-6 text-muted-foreground" />
      </div>
      <div className="space-y-2">
        <h3 className="text-lg font-medium">
          {t("common.permissionRequestScreen.invalidTitle")}
        </h3>
        <p className="text-sm text-muted-foreground">
          {notMember
            ? t("common.permissionRequestScreen.notMemberDescription")
            : t("common.permissionRequestScreen.invalidDescription")}
        </p>
      </div>
      <Button variant="outline" onClick={() => (window.location.href = "/")}>
        {t("common.permissionRequestScreen.goHome")}
      </Button>
    </AccessScreenLayout>
  );
}

function useDuration() {
  const t = useT();
  return (seconds: number) => {
    const minutes = Math.round(seconds / 60);
    if (minutes === 24 * 60) return t("common.permissionRequestScreen.day");
    if (minutes === 60) return t("common.permissionRequestScreen.hour");
    if (minutes % (24 * 60) === 0) {
      return t("common.permissionRequestScreen.days", {
        count: String(minutes / (24 * 60)),
      });
    }
    if (minutes % 60 === 0) {
      return t("common.permissionRequestScreen.hours", {
        count: String(minutes / 60),
      });
    }
    return t("common.permissionRequestScreen.minutes", {
      count: String(minutes),
    });
  };
}

export default function PermissionRequestRoute() {
  const { org, id } = useParams({ from: ROUTE });
  const { claim } = useSearch({ from: ROUTE });
  if (!claim) return <PermissionRequest />;
  return (
    <ConnectOrgGate
      org={org}
      claim={claim}
      next={`/permission-request/${encodeURIComponent(org)}/${encodeURIComponent(id)}?claim=${encodeURIComponent(claim)}`}
    >
      <PermissionRequest />
    </ConnectOrgGate>
  );
}

function PermissionRequest() {
  const t = useT();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const duration = useDuration();
  // When the page opened: "until about HH:MM" if approved now.
  const [openedAt] = useState(() => Date.now());
  const { org, id } = useParams({ from: ROUTE });
  const session = authClient.useSession();
  const user = session.data?.user ?? null;
  const key = KEYS.permissionRequest(org, id, user?.id ?? null);

  const request = useQuery({
    queryKey: key,
    queryFn: () => callStudioTool(org, "PERMISSION_REQUEST_GET", { id }),
    enabled: !!user,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const decide = useMutation({
    mutationFn: (decision: "approve" | "deny") =>
      callStudioTool(org, "PERMISSION_REQUEST_DECIDE", { id, decision }),
    onSuccess: (data, decision) => {
      queryClient.setQueryData(key, {
        request: data.request,
        can_decide: false,
      });
      toast.success(
        decision === "approve"
          ? t("common.permissionRequestScreen.approvedToast")
          : t("common.permissionRequestScreen.deniedToast"),
      );
    },
    onError: (error) => {
      toast.error(error.message);
      // Someone else may have decided, or it expired: show where it stands.
      queryClient.invalidateQueries({ queryKey: key });
    },
  });

  if (session.isPending) return <CenteredSpinner />;

  if (!user) {
    return (
      <AccessScreenLayout>
        <div className="rounded-full bg-primary/10 p-3">
          <Key01 className="h-6 w-6 text-primary" />
        </div>
        <div className="space-y-2">
          <h3 className="text-lg font-medium">
            {t("common.permissionRequestScreen.signInTitle")}
          </h3>
          <p className="text-sm text-muted-foreground">
            {t("common.permissionRequestScreen.signInDescription")}
          </p>
        </div>
        <Button
          className="w-full"
          onClick={() =>
            navigate({
              to: "/login",
              search: { next: `/permission-request/${org}/${id}` },
            })
          }
        >
          {t("common.permissionRequestScreen.signInButton")}
        </Button>
      </AccessScreenLayout>
    );
  }

  if (request.isPending) return <CenteredSpinner />;

  if (request.isError) {
    if (
      request.error instanceof StudioToolError &&
      request.error.status === 403
    ) {
      return <Unavailable notMember />;
    }
    if (/not found/i.test(request.error.message)) {
      return <Unavailable notMember={false} />;
    }
    return (
      <AccessScreenLayout>
        <div className="rounded-full bg-muted p-3">
          <AlertTriangle className="h-6 w-6 text-muted-foreground" />
        </div>
        <p className="text-sm text-muted-foreground">
          {t("common.permissionRequestScreen.loadError")}
        </p>
        <Button variant="outline" onClick={() => request.refetch()}>
          {t("common.permissionRequestScreen.retry")}
        </Button>
      </AccessScreenLayout>
    );
  }

  const { request: r, can_decide, target_role_permissions } = request.data;
  const name = r.requester.name ?? r.requester.email ?? r.requester.id;
  const decider = r.decided_by?.name ?? r.decided_by?.id ?? "";
  const temporary = r.kind === "temporary_grant";
  const seconds = r.duration_seconds ?? 3600;
  const length = duration(seconds);
  const role = r.target_role ?? "";
  // Only meaningful while it can still be approved now.
  const until = new Date(openedAt + seconds * 1000).toLocaleString(undefined, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  // A whole connection is stored as `*`: say what it grants, as a sentence.
  const wholeConnection = (resource: string, tool: string) =>
    tool === "*" && resource.startsWith("conn_");
  const toolLabel = (resource: string, tool: string) =>
    wholeConnection(resource, tool)
      ? t("common.permissionRequestScreen.allTools")
      : tool;
  const chipFont = (resource: string, tool: string) =>
    wholeConnection(resource, tool) ? "font-sans" : "font-mono break-all";
  const already = new Set(
    Object.entries(target_role_permissions ?? {}).flatMap(([res, tools]) =>
      tools.map((tool) => `${res}\u0000${tool}`),
    ),
  );

  return (
    <AccessScreenLayout>
      <div
        className={cn(
          "rounded-full p-3",
          temporary ? "bg-primary/10" : "bg-warning/15",
        )}
      >
        {temporary ? (
          <Clock className="h-6 w-6 text-primary" />
        ) : (
          <Shield01 className="h-6 w-6 text-warning" />
        )}
      </div>
      <div className="space-y-2">
        <p
          className={cn(
            "text-xs font-medium uppercase tracking-wide",
            temporary ? "text-primary" : "text-warning",
          )}
        >
          {temporary
            ? t("common.permissionRequestScreen.temporaryEyebrow", {
                duration: length,
              })
            : t("common.permissionRequestScreen.roleEyebrow")}
        </p>
        <h3 className="text-lg font-medium">
          {temporary
            ? t("common.permissionRequestScreen.temporaryTitle", { name })
            : t("common.permissionRequestScreen.roleTitle", { role })}
        </h3>
        <p className="text-sm text-muted-foreground">
          {temporary
            ? t("common.permissionRequestScreen.temporaryConsequence", {
                name,
                duration: length,
                until,
              })
            : t("common.permissionRequestScreen.roleConsequence", {
                name,
                role,
              })}
        </p>
      </div>

      <div className="w-full space-y-3 rounded-lg border border-border bg-card px-4 py-3 text-left">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("common.permissionRequestScreen.reason")}
          </p>
          <p className="mt-1 whitespace-pre-wrap text-sm text-foreground">
            {r.reason}
          </p>
        </div>
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {temporary
              ? t("common.permissionRequestScreen.permissions")
              : t("common.permissionRequestScreen.roleAdds", { role })}
          </p>
          <ul className="mt-1 space-y-1">
            {Object.entries(r.permissions).map(([resource, tools]) => (
              <li key={resource} className="text-sm">
                {resource !== "self" && (
                  <span className="text-xs text-muted-foreground">
                    {t("common.permissionRequestScreen.onConnection", {
                      id: resource,
                    })}
                  </span>
                )}
                <div className="flex flex-wrap gap-1">
                  {tools.map((tool) => (
                    <code
                      key={tool}
                      className={cn(
                        "rounded px-1.5 py-0.5 text-xs",
                        chipFont(resource, tool),
                        temporary ? "bg-muted" : "bg-warning/15",
                      )}
                    >
                      {temporary || !already.has(`${resource}\u0000${tool}`)
                        ? `${temporary ? "" : "+ "}${toolLabel(resource, tool)}`
                        : toolLabel(resource, tool)}
                    </code>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
        {!temporary && target_role_permissions && (
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("common.permissionRequestScreen.roleHasToday", { role })}
            </p>
            <div className="mt-1 flex flex-wrap gap-1">
              {Object.values(target_role_permissions).flat().length === 0 ? (
                <span className="text-xs text-muted-foreground">
                  {t("common.permissionRequestScreen.roleHasNothing")}
                </span>
              ) : (
                Object.entries(target_role_permissions).flatMap(
                  ([resource, tools]) =>
                    tools.map((tool) => (
                      <code
                        key={`${resource}:${tool}`}
                        className={cn(
                          "rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground",
                          chipFont(resource, tool),
                        )}
                      >
                        {toolLabel(resource, tool)}
                      </code>
                    )),
                )
              )}
            </div>
          </div>
        )}
      </div>

      {r.status === "pending" && can_decide && (
        <div className="flex w-full flex-col gap-2">
          <Button
            onClick={() => decide.mutate("approve")}
            disabled={decide.isPending}
          >
            {decide.isPending
              ? t("common.permissionRequestScreen.deciding")
              : temporary
                ? t("common.permissionRequestScreen.approveTemporary", {
                    duration: length,
                  })
                : t("common.permissionRequestScreen.approveRole", { role })}
          </Button>
          <Button
            variant="ghost"
            onClick={() => decide.mutate("deny")}
            disabled={decide.isPending}
          >
            {t("common.permissionRequestScreen.deny")}
          </Button>
        </div>
      )}
      {r.status === "pending" && !can_decide && (
        <p className="flex items-start gap-2 text-left text-sm text-muted-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          {r.requester.id === user.id
            ? t("common.permissionRequestScreen.cannotDecideOwn")
            : t("common.permissionRequestScreen.cannotDecide")}
        </p>
      )}
      {r.status === "approved" && (
        <p className="text-sm text-muted-foreground">
          {temporary
            ? t("common.permissionRequestScreen.approvedTemporary", {
                name: decider,
              })
            : t("common.permissionRequestScreen.approvedRole", {
                name: decider,
                role,
              })}
        </p>
      )}
      {r.status === "denied" && (
        <p className="text-sm text-muted-foreground">
          {t("common.permissionRequestScreen.denied", { name: decider })}
        </p>
      )}
      {r.status === "expired" && (
        <p className="text-sm text-muted-foreground">
          {t("common.permissionRequestScreen.expired")}
        </p>
      )}
    </AccessScreenLayout>
  );
}
