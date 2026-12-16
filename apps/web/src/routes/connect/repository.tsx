/**
 * A bot sent this link so the person connects a git provider account and
 * picks a repository for the org, with the same flows as Settings →
 * Repositories: the provider's OAuth (GitHub App or GitLab/Bitbucket OAuth) in
 * this tab, back here, then a repository linked from that account.
 */
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import {
  GIT_PROVIDER_KINDS,
  type GitProviderKind,
} from "@decocms/shared/git-providers";
import { useMutation } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { ConnectScreen } from "@/components/connect-screen";
import {
  GitAccountList,
  serviceableAccounts,
} from "@/components/git-account-list";
import { GithubConnectDialog } from "@/components/github-connect-dialog";
import { GitProviderIcon } from "@/components/icons/git-provider-icon";
import { ProviderSearch } from "@/components/repository-picker";
import {
  type GitAccount,
  type GitProviderCapabilities,
  type Repository,
  useGitAccounts,
  useGitProviderCapabilities,
  useLinkRepository,
} from "@/hooks/use-git-providers";
import { useT } from "@/i18n/use-t.ts";
import { authClient } from "@/lib/auth-client";
import { useProjectContext } from "@/sdk";
import {
  CenteredSpinner,
  ChannelClaimNote,
  ConnectOrgGate,
  LinkUnavailable,
  provisionalAccount,
  SignedInAsNote,
  spendChannelClaim,
  useChannelClaim,
} from "./connect-link";

const ROUTE = "/connect-repo/$org/$provider";

const PROVIDER_NAMES = {
  github: "settings.repositories.providerGithub",
  gitlab: "settings.repositories.providerGitlab",
  bitbucket: "settings.repositories.providerBitbucket",
} as const;

function isProvider(value: string): value is GitProviderKind {
  return (GIT_PROVIDER_KINDS as readonly string[]).includes(value);
}

/** The provider's OAuth starter on this deployment, coming back to `returnPath`. */
function connectHref(
  provider: GitProviderKind,
  capabilities: GitProviderCapabilities | undefined,
  returnPath: string,
): string | null {
  const path =
    provider === "github"
      ? capabilities?.github.connectPath
      : capabilities?.[provider].oauthHosts.length
        ? capabilities[provider].connectPath
        : null;
  return path ? `${path}?returnTo=${encodeURIComponent(returnPath)}` : null;
}

/** The link's own path, which login and the provider come back to. */
function linkPath(org: string, provider: string, claim?: string) {
  const path = `/connect-repo/${encodeURIComponent(org)}/${encodeURIComponent(provider)}`;
  return claim ? `${path}?claim=${encodeURIComponent(claim)}` : path;
}

export default function ConnectRepositoryRoute() {
  const t = useT();
  const { org, provider } = useParams({ from: ROUTE });
  const { claim } = useSearch({ from: ROUTE });
  if (!isProvider(provider)) return <LinkUnavailable notMember={false} />;
  return (
    <ConnectOrgGate
      org={org}
      claim={claim}
      next={linkPath(org, provider, claim)}
      app={{
        name: t(PROVIDER_NAMES[provider]),
        logo: <ProviderLogo provider={provider} />,
      }}
    >
      <ConnectRepository provider={provider} />
    </ConnectOrgGate>
  );
}

function ProviderLogo({ provider }: { provider: GitProviderKind }) {
  return (
    <div className="flex size-14 items-center justify-center rounded-2xl border border-border bg-card">
      <GitProviderIcon provider={provider} size={28} />
    </div>
  );
}

function ConnectRepository({ provider }: { provider: GitProviderKind }) {
  const t = useT();
  const navigate = useNavigate();
  const { org } = useProjectContext();
  const search = useSearch({ from: ROUTE });
  const email = authClient.useSession().data?.user.email ?? null;
  const capabilities = useGitProviderCapabilities();
  const accounts = useGitAccounts();
  const claim = useChannelClaim(org.slug, search.claim);
  const link = useLinkRepository();
  const [chosen, setChosen] = useState<GitAccount | null>(null);
  const [linked, setLinked] = useState<Repository | null>(null);
  const [pendingPath, setPendingPath] = useState<string | null>(null);

  const returnPath = linkPath(org.slug, provider);
  const href = connectHref(provider, capabilities.data, returnPath);
  // Picking a repository is the person's go-ahead too: the claim goes first.
  const pick = useMutation({
    mutationFn: async (input: { url: string; accountId: string }) => {
      await spendChannelClaim(org.slug, search.claim);
      return link.mutateAsync(input);
    },
    onSuccess: setLinked,
    onSettled: () => setPendingPath(null),
  });
  const start = useMutation({
    mutationFn: async (target: string) => {
      await spendChannelClaim(org.slug, search.claim);
      window.location.assign(target);
    },
  });

  const name = t(PROVIDER_NAMES[provider]);
  const who = [provisionalAccount(email) ?? email, org.name]
    .filter(Boolean)
    .join(" · ");
  const logo = <ProviderLogo provider={provider} />;

  if (capabilities.isPending || accounts.isPending) return <CenteredSpinner />;

  if (linked) {
    return (
      <ConnectScreen
        connected
        logo={logo}
        title={t("common.connectLink.connected", { name: linked.path })}
        who={who}
        footer={t("common.connectLink.connectedNote")}
      />
    );
  }

  // Back from GitHub: choose the account and the repositories to grant.
  const dialog =
    provider === "github" && search.git_flow ? (
      <GithubConnectDialog
        key={search.git_flow}
        flowId={search.git_flow}
        initialInstallationId={search.git_installation}
        returning={search.git_return === true}
        requested={search.git_notice === "requested"}
        returnPath={returnPath}
        onClose={() => void navigate({ to: ".", search: {}, replace: true })}
      />
    ) : null;

  const usable = serviceableAccounts(accounts.data).filter(
    (account) => account.type === provider,
  );
  const account = chosen ?? (usable.length === 1 ? usable[0] : null);

  if (usable.length > 0) {
    return (
      <>
        {dialog}
        <ConnectScreen
          logo={logo}
          title={t("common.connectLink.chooseRepository", { name })}
          who={who}
          footer={
            pick.error
              ? t("common.connectLink.failed", { error: pick.error.message })
              : undefined
          }
        >
          <SignedInAsNote email={email} />
          <ChannelClaimNote claim={claim.data} />
          <div className="overflow-hidden rounded-xl border border-border bg-card text-left">
            {account ? (
              <ProviderSearch
                key={account.id}
                account={account}
                pendingPath={pendingPath}
                onLink={(url, path) => {
                  setPendingPath(path);
                  pick.mutate({ url, accountId: account.id });
                }}
              />
            ) : (
              <GitAccountList
                title={t("common.connectLink.chooseAccount")}
                accounts={usable}
                onSelect={setChosen}
                disabled={false}
              />
            )}
          </div>
          {href && (
            <Button
              variant="ghost"
              disabled={start.isPending}
              onClick={() => start.mutate(href)}
            >
              {t("common.connectLink.anotherAccount", { name })}
            </Button>
          )}
        </ConnectScreen>
      </>
    );
  }

  const leaving = start.isPending || start.isSuccess;
  const problem = !leaving && (!href || search.git_error || start.error);
  return (
    <>
      {dialog}
      <ConnectScreen
        problem={problem ? "failed" : undefined}
        logo={logo}
        title={t("common.connectLink.title", { name })}
        who={who}
        footer={
          leaving
            ? undefined
            : !href
              ? t("common.connectLink.gitUnavailable", { name })
              : start.error
                ? t("common.connectLink.failed", { error: start.error.message })
                : search.git_error
                  ? t("common.connectLink.gitFailed", { name })
                  : search.git_notice === "requested"
                    ? t("common.connectLink.gitRequested", { name })
                    : undefined
        }
      >
        {!leaving && <SignedInAsNote email={email} />}
        {!leaving && <ChannelClaimNote claim={claim.data} />}
        {href && (
          <Button
            size="lg"
            disabled={leaving}
            onClick={() => start.mutate(href)}
          >
            {leaving ? (
              <>
                <Spinner className="size-4" />
                {t("common.connectLink.opening", { name })}
              </>
            ) : (
              t("common.connectLink.connect", { name })
            )}
          </Button>
        )}
      </ConnectScreen>
    </>
  );
}
