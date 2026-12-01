/**
 * A bot (or any member) asked for permissions it lacks and sent this link.
 * The person sees who asks, for what, why and for how long, and approves or
 * denies, signed in. Opening the page decides nothing.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { AlertTriangle, Key01, LinkBroken01 } from "@untitledui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { toast } from "sonner";
import { AccessScreenLayout } from "@/components/access-screen-layout";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { KEYS } from "@/lib/query-keys";
import { callStudioTool, StudioToolError } from "@/lib/studio-tools";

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
  const t = useT();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const duration = useDuration();
  const { org, id } = useParams({ from: "/permission-request/$org/$id" });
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

  const { request: r, can_decide } = request.data;
  const name = r.requester.name ?? r.requester.email ?? r.requester.id;
  const decider = r.decided_by?.name ?? r.decided_by?.id ?? "";

  return (
    <AccessScreenLayout>
      <div className="rounded-full bg-primary/10 p-3">
        <Key01 className="h-6 w-6 text-primary" />
      </div>
      <div className="space-y-2">
        <h3 className="text-lg font-medium">
          {t("common.permissionRequestScreen.title", { name })}
        </h3>
        <p className="text-sm text-muted-foreground">
          {r.kind === "temporary_grant"
            ? t("common.permissionRequestScreen.temporaryDescription", {
                name,
                duration: duration(r.duration_seconds ?? 3600),
              })
            : t("common.permissionRequestScreen.roleDescription", {
                role: r.target_role ?? "",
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
            {t("common.permissionRequestScreen.permissions")}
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
                      className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all"
                    >
                      {tool}
                    </code>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {r.status === "pending" && can_decide && (
        <div className="flex w-full flex-col gap-2">
          <Button
            onClick={() => decide.mutate("approve")}
            disabled={decide.isPending}
          >
            {decide.isPending
              ? t("common.permissionRequestScreen.deciding")
              : t("common.permissionRequestScreen.approve")}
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
          {t("common.permissionRequestScreen.cannotDecide")}
        </p>
      )}
      {r.status === "approved" && (
        <p className="text-sm text-muted-foreground">
          {t("common.permissionRequestScreen.approved", { name: decider })}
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
