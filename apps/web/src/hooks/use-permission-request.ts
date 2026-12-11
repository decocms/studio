/**
 * A permission request as the signed-in viewer sees it, and their decision.
 * Shared by the permission request page and its inline card in chat.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { KEYS } from "@/lib/query-keys";
import { callStudioTool } from "@/lib/studio-tools";

export function usePermissionRequest(org: string, id: string) {
  const t = useT();
  const queryClient = useQueryClient();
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
        target_role_permissions: request.data?.target_role_permissions ?? null,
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

  return { session, user, request, decide };
}

export function usePermissionDuration() {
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
