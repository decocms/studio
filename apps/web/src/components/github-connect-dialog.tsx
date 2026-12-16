import { useState, useSyncExternalStore } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import { ArrowRight, LinkExternal01, RefreshCw01 } from "@untitledui/icons";
import { toast } from "sonner";
import { Avatar } from "@decocms/ui/components/avatar.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@decocms/ui/components/dialog.tsx";
import { Checkbox } from "@decocms/ui/components/checkbox.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { GitHubIcon } from "@/components/icons/github-icon";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useGitProviderCapabilities } from "@/hooks/use-git-providers";
import { KEYS } from "@/lib/query-keys";
import { useProjectContext } from "@/sdk";
import { useT } from "@/i18n/use-t";

const flowSchema = z.object({
  installations: z.array(
    z.object({
      installationId: z.number(),
      login: z.string(),
      avatarUrl: z.string().nullable(),
    }),
  ),
  /** Accounts the user sees but may not share from, with the reason. */
  blocked: z
    .array(
      z.object({
        login: z.string(),
        avatarUrl: z.string().nullable(),
        reason: z.enum(["not_admin"]),
      }),
    )
    .default([]),
  /** Where an owner installs the App on a missing account. */
  appInstallUrl: z.string().url().nullable().default(null),
});

const repositoryPageSchema = z.object({
  repositories: z.array(z.object({ id: z.number(), name: z.string() })),
  hasMore: z.boolean(),
  accountVersion: z.string().nullable(),
  selectedRepositoryIds: z
    .array(z.number().int().positive().safe())
    .default([]),
  /** Repositories the user sees in the installation but does not administer. */
  nonAdminCount: z.number().int().nonnegative().default(0),
});

type RepositoryGrant = {
  installationId: number;
  repositoryIds: number[];
  accountVersion: string | null;
};

class FlowError extends Error {
  constructor(readonly status: number) {
    super("GitHub connection request failed");
  }
}

async function requestFlow(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  if (!response.ok) throw new FlowError(response.status);
  return response;
}

const getSnapshot = () => null;

function broadcast(name: string, message: string) {
  const channel = new BroadcastChannel(name);
  channel.postMessage(message);
  channel.close();
}

/** Row-shaped placeholders, so the list does not jump when the rows arrive. */
function AccountListSkeleton() {
  return (
    <div aria-hidden className="divide-y divide-border">
      {Array.from({ length: 3 }, (_, index) => (
        <div key={index} className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="size-8 rounded-full" />
          <Skeleton className="h-4 w-40" />
        </div>
      ))}
    </div>
  );
}

function RepositoryListSkeleton() {
  return (
    <div aria-hidden className="space-y-2 py-1">
      {Array.from({ length: 5 }, (_, index) => (
        <div key={index} className="flex items-center gap-2 py-1">
          <Skeleton className="size-4 rounded-sm" />
          <Skeleton className="h-4 w-48" />
        </div>
      ))}
    </div>
  );
}

export function GithubConnectDialog({
  flowId,
  initialInstallationId,
  returning,
  requested = false,
  returnPath,
  onClose,
}: {
  flowId: string;
  initialInstallationId?: number;
  returning: boolean;
  /** GitHub reported an install request waiting for an organization owner. */
  requested?: boolean;
  /** Where GitHub sends the person back to; Settings → Repositories by default. */
  returnPath?: string;
  onClose: () => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const backTo = returnPath ?? `/${org.slug}/settings/repositories`;
  const queryClient = useQueryClient();
  const [chosenInstallation, setSelectedInstallation] = useState<
    number | null | undefined
  >(undefined);
  // The returned tab closes itself, so its notice is relayed to this one.
  const [requestRelayed, setRequestRelayed] = useState(false);
  const installRequested = requested || requestRelayed;
  const capabilities = useGitProviderCapabilities();
  const path = `/api/${encodeURIComponent(org.slug)}/git-providers/github/flows/${encodeURIComponent(flowId)}`;
  const channelName = `github-connect:${org.id}:${flowId}`;
  const flow = useQuery({
    queryKey: KEYS.githubConnectFlow(org.id, flowId),
    queryFn: async () =>
      flowSchema.parse(await (await requestFlow(path)).json()),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: "always",
  });
  const selectedInstallation =
    chosenInstallation !== undefined
      ? chosenInstallation
      : flow.data?.installations.some(
            (installation) =>
              installation.installationId === initialInstallationId,
          )
        ? (initialInstallationId ?? null)
        : null;

  function finish() {
    void queryClient.invalidateQueries({ queryKey: KEYS.gitAccounts(org.id) });
    void queryClient.invalidateQueries({ queryKey: KEYS.repositories(org.id) });
    void queryClient.invalidateQueries({
      queryKey: KEYS.providerRepoSearch(org.id, "", "").slice(0, 2),
    });
    onClose();
  }

  // The setup tab announces its return. Only close it after the original tab
  // acknowledges receipt; a standalone return still has a usable picker.
  useSyncExternalStore(
    () => {
      const channel = new BroadcastChannel(channelName);
      // Separate GitHub windows can leave this document visible while unfocused.
      const refresh = () => {
        if (!returning) void flow.refetch({ cancelRefetch: false });
      };
      window.addEventListener("focus", refresh);
      channel.onmessage = (event: MessageEvent<unknown>) => {
        if (
          (event.data === "refresh" || event.data === "requested") &&
          !returning
        ) {
          if (event.data === "requested") setRequestRelayed(true);
          void flow.refetch();
          channel.postMessage("ack");
        } else if (event.data === "ack" && returning) {
          window.close();
        } else if (event.data === "complete") {
          finish();
        }
      };
      if (returning) channel.postMessage(requested ? "requested" : "refresh");
      return () => {
        window.removeEventListener("focus", refresh);
        channel.close();
      };
    },
    getSnapshot,
    getSnapshot,
  );

  const connect = useMutation({
    mutationFn: async (grant: RepositoryGrant) =>
      requestFlow(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(grant),
      }),
    onSuccess: () => {
      broadcast(channelName, "complete");
      toast.success(t("settings.repositories.githubConnected"));
      finish();
    },
    onError: (error) => {
      toast.error(
        t(
          error instanceof FlowError && error.status === 409
            ? "settings.repositories.githubAccessChanged"
            : "settings.repositories.oauthFailed",
        ),
      );
    },
  });
  const cancel = useMutation({
    mutationFn: () => requestFlow(path, { method: "DELETE" }),
    onSuccess: onClose,
    onError: () => toast.error(t("settings.repositories.failed")),
  });
  const returnTo = `${backTo}?git_flow=${flowId}&git_return=true`;
  const installPath = capabilities.data?.github.installPath;
  const installUrl = installPath
    ? `${installPath}?returnTo=${encodeURIComponent(returnTo)}`
    : undefined;
  const connectPath = capabilities.data?.github.connectPath;
  const restartUrl = connectPath
    ? `${connectPath}?returnTo=${encodeURIComponent(`${backTo}${initialInstallationId ? `?git_installation=${initialInstallationId}` : ""}`)}`
    : undefined;
  const expired = flow.error instanceof FlowError && flow.error.status === 410;
  const busy = connect.isPending || cancel.isPending;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) cancel.mutate();
      }}
    >
      <DialogContent className="sm:max-w-lg p-0 gap-0 overflow-hidden">
        <DialogHeader className="px-4 py-4 border-b border-border">
          <DialogTitle>
            {t(
              selectedInstallation === null
                ? "settings.repositories.addGithubAccount"
                : "settings.repositories.githubSelectTitle",
            )}
          </DialogTitle>
          <DialogDescription>
            {t(
              selectedInstallation === null
                ? "settings.repositories.githubShareHint"
                : "settings.repositories.githubSelectedShareHint",
              {
                organization: org.name,
              },
            )}
          </DialogDescription>
        </DialogHeader>
        {selectedInstallation !== null ? (
          <RepositoryGrantPicker
            key={selectedInstallation}
            path={path}
            orgId={org.id}
            flowId={flowId}
            installationId={selectedInstallation}
            account={
              flow.data?.installations.find(
                (installation) =>
                  installation.installationId === selectedInstallation,
              )?.login ?? ""
            }
            busy={busy}
            changed={
              connect.error instanceof FlowError && connect.error.status === 409
            }
            onConnect={(grant) => connect.mutate(grant)}
            onBack={() => {
              setSelectedInstallation(null);
              connect.reset();
            }}
          />
        ) : (
          <div className="max-h-80 overflow-y-auto">
            {flow.isPending ? (
              <AccountListSkeleton />
            ) : flow.isError ? (
              <p role="alert" className="p-4 text-sm text-destructive">
                {t(
                  expired
                    ? "settings.repositories.oauthExpired"
                    : "settings.repositories.githubRefreshFailed",
                )}
              </p>
            ) : (
              <>
                {installRequested && (
                  <div
                    role="status"
                    className="border-b border-border bg-warning/10 px-4 py-3 text-sm"
                  >
                    {t("settings.repositories.githubInstallRequested")}{" "}
                    <AppInstallLink url={flow.data.appInstallUrl} />
                  </div>
                )}
                {flow.data.installations.length === 0 &&
                  flow.data.blocked.length === 0 && (
                    <div className="px-4 py-6 text-sm text-muted-foreground">
                      {t("settings.repositories.githubInstallHint")}
                    </div>
                  )}
                {flow.data.installations.map((installation) => (
                  <Button
                    key={installation.installationId}
                    variant="ghost"
                    disabled={busy || flow.isFetching}
                    className="w-full h-auto rounded-none justify-start gap-3 px-4 py-3"
                    onClick={() =>
                      setSelectedInstallation(installation.installationId)
                    }
                  >
                    <Avatar
                      url={installation.avatarUrl ?? undefined}
                      fallback={<GitHubIcon size={16} />}
                      size="sm"
                      shape="circle"
                      muted
                    />
                    <span className="flex-1 min-w-0 text-left truncate">
                      {installation.login}
                    </span>
                    <ArrowRight size={16} />
                  </Button>
                ))}
                {flow.data.blocked.map((account) => (
                  <div
                    key={account.login}
                    className="flex items-start gap-3 px-4 py-3"
                  >
                    <Avatar
                      url={account.avatarUrl ?? undefined}
                      fallback={<GitHubIcon size={16} />}
                      size="sm"
                      shape="circle"
                      muted
                    />
                    <div className="flex-1 min-w-0 text-sm">
                      <p className="truncate text-muted-foreground">
                        {account.login}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t("settings.repositories.githubBlockedNotAdmin", {
                          account: account.login,
                        })}
                      </p>
                    </div>
                  </div>
                ))}
                {!installRequested && (
                  <p className="px-4 py-3 text-xs text-muted-foreground">
                    {t("settings.repositories.githubMissingAccountHint")}{" "}
                    <AppInstallLink url={flow.data.appInstallUrl} />
                  </p>
                )}
              </>
            )}
          </div>
        )}
        {selectedInstallation === null && (
          <div className="border-t border-border px-4 py-3 flex flex-wrap gap-2">
            {!expired && installUrl && (
              <Button variant="outline" size="sm" asChild disabled={busy}>
                <a
                  href={busy ? undefined : installUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-disabled={busy}
                >
                  <LinkExternal01 size={14} />
                  {t("settings.repositories.installGithubAccount")}
                </a>
              </Button>
            )}
            {!expired && (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy || flow.isFetching}
                onClick={() => void flow.refetch()}
              >
                <RefreshCw01 size={14} />
                {t("settings.repositories.checkGithubAccess")}
              </Button>
            )}
            {restartUrl && (
              <Button variant="ghost" size="sm" asChild disabled={busy}>
                <a href={busy ? undefined : restartUrl} aria-disabled={busy}>
                  {t(
                    expired
                      ? "settings.repositories.tryAgain"
                      : "settings.repositories.switchGithubUser",
                  )}
                </a>
              </Button>
            )}
          </div>
        )}
        {!expired && selectedInstallation === null && (
          <p className="px-4 pb-4 text-xs text-muted-foreground">
            {t("settings.repositories.githubReturnHint")}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The App's public install page, which only an account owner can complete. */
function AppInstallLink({ url }: { url: string | null }) {
  if (!url) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="break-all text-foreground underline underline-offset-2"
    >
      {url.replace(/^https:\/\//, "")}
    </a>
  );
}

function RepositoryGrantPicker({
  path,
  orgId,
  flowId,
  installationId,
  account,
  busy,
  changed,
  onConnect,
  onBack,
}: {
  path: string;
  orgId: string;
  flowId: string;
  installationId: number;
  /** The GitHub account or organization login of the installation. */
  account: string;
  busy: boolean;
  changed: boolean;
  onConnect: (grant: RepositoryGrant) => void;
  onBack: () => void;
}) {
  const t = useT();
  const [selection, setSelection] = useState<Pick<
    RepositoryGrant,
    "repositoryIds" | "accountVersion"
  > | null>(null);
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query.trim(), 300);
  const repositories = useInfiniteQuery({
    queryKey: KEYS.githubConnectRepositories(
      orgId,
      flowId,
      installationId,
      debouncedQuery,
    ),
    initialPageParam: 1,
    queryFn: async ({ pageParam }) =>
      repositoryPageSchema.parse(
        await (
          await requestFlow(
            `${path}/repositories?installationId=${installationId}&page=${pageParam}${debouncedQuery ? `&query=${encodeURIComponent(debouncedQuery)}` : ""}`,
          )
        ).json(),
      ),
    getNextPageParam: (lastPage, pages) =>
      lastPage.hasMore ? pages.length + 1 : undefined,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const first = repositories.data?.pages[0];
  if (selection === null && first) {
    setSelection({
      repositoryIds: first.selectedRepositoryIds,
      accountVersion: first.accountVersion,
    });
  }
  const selected = selection?.repositoryIds ?? [];
  const choices = [
    ...new Map(
      repositories.data?.pages
        .flatMap((page) => page.repositories)
        .map((repo) => [repo.id, repo]),
    ).values(),
  ];
  return (
    <div className="p-4 space-y-3">
      {first?.accountVersion && (
        <p className="text-sm text-muted-foreground">
          {t("settings.repositories.githubReplaceHint")}
        </p>
      )}
      {first?.selectedRepositoryIds.length ? (
        <p className="text-sm text-muted-foreground">
          {t("settings.repositories.githubPreselectedHint")}
        </p>
      ) : null}
      <Input
        aria-label={t("settings.repositories.githubFilterRepos")}
        placeholder={t("settings.repositories.githubFilterRepos")}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {repositories.isPending ? (
        <RepositoryListSkeleton />
      ) : (
        <div className="max-h-64 overflow-y-auto space-y-2">
          {choices.map((repo) => (
            <label
              key={repo.id}
              className="flex items-center gap-2 text-sm py-1"
            >
              <Checkbox
                checked={selected.includes(repo.id)}
                disabled={
                  busy ||
                  (!selected.includes(repo.id) && selected.length >= 500)
                }
                onCheckedChange={(checked) =>
                  setSelection((current) =>
                    current
                      ? {
                          ...current,
                          repositoryIds:
                            checked === true
                              ? [...current.repositoryIds, repo.id]
                              : current.repositoryIds.filter(
                                  (id) => id !== repo.id,
                                ),
                        }
                      : current,
                  )
                }
              />
              <span className="break-all">{repo.name}</span>
            </label>
          ))}
          {choices.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {debouncedQuery
                ? t("settings.repositories.githubSearchNoMatches")
                : first?.nonAdminCount
                  ? t("settings.repositories.githubNoAdminRepos", { account })
                  : t("settings.repositories.githubNoRepos")}
            </p>
          )}
        </div>
      )}
      {!repositories.isPending && account && (
        <p className="text-xs text-muted-foreground">
          {t("settings.repositories.githubRepoNotSelectedHint", { account })}
        </p>
      )}
      {(repositories.isError || changed) && (
        <p role="alert" className="text-sm text-destructive">
          {t(
            changed
              ? "settings.repositories.githubAccessChanged"
              : "settings.repositories.githubRefreshFailed",
          )}
        </p>
      )}
      {repositories.isError && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => void repositories.refetch()}
        >
          {t("settings.repositories.tryAgain")}
        </Button>
      )}
      {repositories.hasNextPage && (
        <Button
          variant="ghost"
          size="sm"
          disabled={repositories.isFetching || busy}
          onClick={() => void repositories.fetchNextPage()}
        >
          {t("settings.repositories.githubMoreRepos")}
        </Button>
      )}
      <div className="flex flex-wrap justify-between gap-2">
        <Button variant="outline" disabled={busy} onClick={onBack}>
          {t("settings.repositories.githubBack")}
        </Button>
        <Button
          disabled={
            busy ||
            changed ||
            !first ||
            repositories.isError ||
            selected.length === 0 ||
            selected.length > 500
          }
          onClick={() => {
            if (selection)
              onConnect({
                installationId,
                repositoryIds: selected,
                accountVersion: selection.accountVersion,
              });
          }}
        >
          {t(
            selected.length === 1
              ? "settings.repositories.githubSaveOneRepo"
              : "settings.repositories.githubSaveRepos",
            {
              count: String(selected.length),
            },
          )}
        </Button>
      </div>
    </div>
  );
}
