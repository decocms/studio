/**
 * The site's repository, so the analysis also reads the code behind each
 * finding. Optional: without it the analysis runs on the data and the live
 * site. A member picks one of the repositories linked to the org; with no
 * pick, the engine reads the one on the site's project in Studio.
 */

import { useId, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Edit03 } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@decocms/ui/components/select.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { GitProviderIcon } from "@/components/icons/git-provider-icon";
import { useRepositories } from "@/hooks/use-git-providers";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useT } from "@/i18n/use-t.ts";
import { LOCALSTORAGE_KEYS } from "@/lib/localstorage-keys";
import { useProjectContext } from "@/sdk";
import { errorText } from "./opportunity-view.ts";
import {
  codeRepoOf,
  currentRepo,
  findLinkedRepo,
  repoLabel,
} from "./site-repo.ts";
import { useCanEditSetup } from "./store-domain.tsx";
import { useSiteProfile, useUpdateCodeRepo } from "./use-plan-diagnosis.ts";

/** Whether the setup card stops asking for the repository, in this browser. */
export function useRepoNeedDismissed() {
  const { org } = useProjectContext();
  return useLocalStorage<boolean>(
    LOCALSTORAGE_KEYS.planRepoNeedDismissed(org.id),
    false,
  );
}

function SettingsLink() {
  const t = useT();
  const { org } = useProjectContext();
  return (
    <Button asChild variant="outline" size="sm">
      <Link to="/$org/settings/repositories" params={{ org: org.slug }}>
        {t("plan.opportunities.repo.connect")}
      </Link>
    </Button>
  );
}

function SiteRepoForm({
  initial = null,
  onSaved,
  onCancel,
  onSkip,
}: {
  /** The profile's `code_repo`; when set, the form offers to remove it. */
  initial?: string | null;
  onSaved?: () => void;
  onCancel?: () => void;
  onSkip?: () => void;
}) {
  const t = useT();
  const selectId = useId();
  const repos = useRepositories();
  const update = useUpdateCodeRepo();
  const [picked, setPicked] = useState<string | null>(null);

  const cancelOrSkip = (
    <>
      {onSkip && (
        <Button type="button" variant="ghost" size="sm" onClick={onSkip}>
          {t("plan.opportunities.repo.skip")}
        </Button>
      )}
      {onCancel && (
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("plan.opportunities.repo.cancel")}
        </Button>
      )}
    </>
  );

  if (repos.isPending) return <Skeleton className="h-9 w-full" />;
  const list = repos.data ?? [];
  if (repos.isError || list.length === 0) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p className="text-xs text-muted-foreground">
          {repos.isError
            ? t("plan.opportunities.repo.loadFailed")
            : t("plan.opportunities.repo.noRepos")}
        </p>
        <div className="flex flex-wrap gap-2">
          <SettingsLink />
          {cancelOrSkip}
        </div>
      </div>
    );
  }

  const repoId = picked ?? findLinkedRepo(initial, list)?.id ?? "";
  const repo = list.find((r) => r.id === repoId);
  const failure = update.isError
    ? (errorText(update.error) ?? t("plan.opportunities.repo.failed"))
    : null;

  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!repo || update.isPending) return;
        update.mutate(codeRepoOf(repo), { onSuccess: () => onSaved?.() });
      }}
    >
      <label htmlFor={selectId} className="text-xs text-muted-foreground">
        {t("plan.opportunities.repo.label")}
      </label>
      <div className="flex flex-wrap gap-2">
        <Select value={repoId} onValueChange={setPicked}>
          <SelectTrigger id={selectId} className="min-w-0 flex-1">
            <SelectValue
              placeholder={t("plan.opportunities.repo.placeholder")}
            />
          </SelectTrigger>
          <SelectContent>
            {list.map((r) => (
              <SelectItem key={r.id} value={r.id}>
                <GitProviderIcon provider={r.provider} size={14} />
                {repoLabel(codeRepoOf(r))}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="submit"
          size="sm"
          className="shrink-0"
          disabled={!repo || update.isPending}
        >
          {update.isPending && <Spinner size="2xs" />}
          {t("plan.opportunities.repo.save")}
        </Button>
        {initial && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0"
            disabled={update.isPending}
            onClick={() =>
              update.mutate(null, { onSuccess: () => onSaved?.() })
            }
          >
            {t("plan.opportunities.repo.clear")}
          </Button>
        )}
        {cancelOrSkip}
      </div>
      {failure && (
        <p role="alert" className="break-words text-xs text-destructive">
          {failure}
        </p>
      )}
    </form>
  );
}

/** The setup card's step: pick a repository, or skip it for good. */
export function RepositoryNeed() {
  const t = useT();
  const [, setDismissed] = useRepoNeedDismissed();
  const dismiss = () => setDismissed(true);
  return (
    <div className="flex w-full flex-col items-start gap-2">
      <p className="text-sm text-foreground">
        {t("plan.opportunities.setup.repository")}
      </p>
      <div className="w-full max-w-md">
        <SiteRepoForm onSaved={dismiss} onSkip={dismiss} />
      </div>
    </div>
  );
}

/** "Site code: owner/name · Change", for when the site moves to another
 *  repository. Hidden until the store is known. */
export function SiteRepoRow() {
  const t = useT();
  const profile = useSiteProfile();
  const canEdit = useCanEditSetup();
  const [editing, setEditing] = useState(false);

  if (!profile.data) return null;
  const current = currentRepo(profile.data);

  if (editing) {
    return (
      <div className="max-w-md">
        <SiteRepoForm
          initial={profile.data.code_repo}
          onSaved={() => setEditing(false)}
          onCancel={() => setEditing(false)}
        />
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <span className="min-w-0 truncate">
        {current
          ? t(
              current.picked
                ? "plan.opportunities.repo.current"
                : "plan.opportunities.repo.currentDetected",
              { repo: current.label },
            )
          : t("plan.opportunities.repo.none")}
      </span>
      {canEdit && (
        <Button
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2"
          onClick={() => setEditing(true)}
        >
          <Edit03 />
          {current
            ? t("plan.opportunities.repo.change")
            : t("plan.opportunities.repo.link")}
        </Button>
      )}
    </div>
  );
}
