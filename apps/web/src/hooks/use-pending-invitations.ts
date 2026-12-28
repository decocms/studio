import { useQuery } from "@tanstack/react-query";
import type { Invitation } from "@/components/sidebar/types";
import { authClient } from "@/lib/auth-client";
import { KEYS } from "@/lib/query-keys";

export type { Invitation };

export function usePendingInvitations(): {
  invitations: Invitation[];
  /** Re-fetch the underlying invitation list — call after accept/decline so
   *  the row (and the breadcrumb dot) clear without a full page reload. */
  refetch: () => void;
} {
  const { data: session } = authClient.useSession();
  const user = session?.user;
  const { data, refetch } = useQuery({
    queryKey: KEYS.userInvitations(user?.id),
    queryFn: async () => {
      const res = await authClient.organization.listUserInvitations();
      if (res.error) throw new Error(res.error.message ?? "invitations");
      return (res.data ?? []) as Invitation[];
    },
    // Better Auth (1.7) lists invitations only to a verified address and
    // answers 403 otherwise; an unverified user has none to see.
    enabled: !!user && user.emailVerified === true,
    retry: false,
  });
  const invitations = (data ?? []).filter(
    (inv) => inv.status === "pending" && new Date(inv.expiresAt) > new Date(),
  );
  return { invitations, refetch: () => void refetch() };
}
