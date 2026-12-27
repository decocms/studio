import type { SecretInfo } from "@/hooks/use-secrets";
import { Suspense, useState } from "react";
import {
  AlertCircle,
  Eye,
  EyeOff,
  Lock01,
  Plus,
  Trash01,
  User01,
  Users01,
} from "@untitledui/icons";
import { toast } from "sonner";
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
import { Button } from "@decocms/ui/components/button.tsx";
import { EmptyState } from "@decocms/ui/components/empty-state.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@decocms/ui/components/dialog.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@decocms/ui/components/select.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { Textarea } from "@decocms/ui/components/textarea.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { ErrorBoundary } from "@/components/error-boundary";
import { Page } from "@/components/page";
import {
  SettingsCard,
  SettingsPage,
} from "@/components/settings/settings-section";
import { useT } from "@/i18n/use-t.ts";
import {
  type SecretScopeKind,
  useCreateSecret,
  useDeleteSecret,
  useSecrets,
} from "@/hooks/use-secrets";

function ErrorFallback({ error }: { error: Error }) {
  const t = useT();
  return (
    <div className="p-4 rounded-md bg-destructive/10 text-destructive flex items-center gap-2">
      <AlertCircle size={16} />
      <span className="text-sm font-medium">
        {t("settings.secrets.failedToLoadError", { error: error.message })}
      </span>
    </div>
  );
}

function ScopeBadge({ scope }: { scope: SecretScopeKind }) {
  const t = useT();
  const Icon = scope === "user" ? User01 : Users01;
  const label =
    scope === "user"
      ? t("settings.secrets.scopePrivate")
      : t("settings.secrets.scopeOrganization");
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-muted text-muted-foreground text-xs">
      <Icon size={12} />
      {label}
    </span>
  );
}

function SecretRow({
  secret,
  onDelete,
}: {
  secret: SecretInfo;
  onDelete: (secret: SecretInfo) => void;
}) {
  const t = useT();
  return (
    <div className="flex items-start justify-between gap-4 py-3 border-b border-border/60 last:border-b-0">
      <div className="flex items-start gap-3 min-w-0">
        <div className="size-9 rounded-md bg-muted flex items-center justify-center shrink-0">
          <Lock01 size={16} className="text-muted-foreground" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-medium text-sm truncate">{secret.name}</span>
            <ScopeBadge scope={secret.scope} />
          </div>
          {secret.description ? (
            <p className="text-xs text-muted-foreground mt-0.5 truncate">
              {secret.description}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-xs text-muted-foreground">
          {new Date(secret.createdAt).toLocaleDateString()}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("settings.secrets.deleteButton")}
          onClick={() => onDelete(secret)}
        >
          <Trash01 size={14} />
        </Button>
      </div>
    </div>
  );
}

function NoSecrets({ action }: { action?: React.ReactNode }) {
  const t = useT();
  return (
    <SettingsCard>
      <EmptyState
        size="inline"
        icon={<Lock01 />}
        title={t("settings.secrets.emptyTitle")}
        description={t("settings.secrets.emptyDescription")}
      >
        {action}
      </EmptyState>
    </SettingsCard>
  );
}

interface CreateSecretDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function CreateSecretDialog({ open, onOpenChange }: CreateSecretDialogProps) {
  const t = useT();
  const [scope, setScope] = useState<SecretScopeKind>("organization");
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [description, setDescription] = useState("");
  const [showValue, setShowValue] = useState(false);
  const valueToggleLabel = t(
    showValue ? "settings.secrets.hideValue" : "settings.secrets.showValue",
  );
  const createSecret = useCreateSecret();

  function reset() {
    setScope("organization");
    setName("");
    setValue("");
    setDescription("");
    setShowValue(false);
  }

  // Single close path so Cancel and Radix's outside-click/Escape both clear
  // the form. Calling onOpenChange(false) directly skips the wrapper below,
  // because Radix only fires its onOpenChange when *it* initiates the close.
  function handleClose() {
    reset();
    onOpenChange(false);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim() || !value) return;
    try {
      await createSecret.mutateAsync({
        scope,
        name: name.trim(),
        value,
        description: description.trim() || undefined,
      });
      toast.success(t("settings.secrets.secretCreated", { name: name.trim() }));
      handleClose();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("settings.secrets.failedToCreateSecret"),
      );
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) handleClose();
        else onOpenChange(o);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("settings.secrets.newSecretTitle")}</DialogTitle>
          <DialogDescription>
            {t("settings.secrets.newSecretDescription")}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="secret-scope">
              {t("settings.secrets.scopeLabel")}
            </Label>
            <Select
              value={scope}
              onValueChange={(v) => setScope(v as SecretScopeKind)}
            >
              <SelectTrigger id="secret-scope">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="organization">
                  {t("settings.secrets.scopeOrganizationDescription")}
                </SelectItem>
                <SelectItem value="user">
                  {t("settings.secrets.scopePrivateDescription")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="secret-name">
              {t("settings.secrets.nameLabel")}
            </Label>
            <Input
              id="secret-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("settings.secrets.namePlaceholder")}
              autoComplete="off"
              required
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.secrets.nameHelp")}
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="secret-value">
                {t("settings.secrets.valueLabel")}
              </Label>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-pressed={showValue}
                aria-label={valueToggleLabel}
                title={valueToggleLabel}
                onClick={() => setShowValue((shown) => !shown)}
              >
                {showValue ? <EyeOff size={14} /> : <Eye size={14} />}
              </Button>
            </div>
            {/* A textarea, not a password input: an input drops the line
                breaks of a pasted multi-line value such as a `.env` file. */}
            <Textarea
              id="secret-value"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              rows={3}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              className={cn(
                "font-mono",
                !showValue && "[-webkit-text-security:disc]",
              )}
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="secret-description">
              {t("settings.secrets.descriptionLabel")}
            </Label>
            <Textarea
              id="secret-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
              placeholder={t("settings.secrets.descriptionPlaceholder")}
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={handleClose}
              disabled={createSecret.isPending}
            >
              {t("settings.secrets.cancelButton")}
            </Button>
            <Button
              type="submit"
              disabled={createSecret.isPending || !name.trim() || !value}
            >
              {createSecret.isPending
                ? t("settings.secrets.creatingButton")
                : t("settings.secrets.createButton")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteSecretDialog({
  secret,
  onClose,
}: {
  secret: SecretInfo | null;
  onClose: () => void;
}) {
  const t = useT();
  const deleteSecret = useDeleteSecret();

  async function handleDelete(event: React.MouseEvent) {
    // Keep the dialog open until the call settles so a failure is visible.
    event.preventDefault();
    if (!secret) return;
    try {
      await deleteSecret.mutateAsync(secret.id);
      toast.success(t("settings.secrets.secretDeleted", { name: secret.name }));
      onClose();
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : t("settings.secrets.failedToDeleteSecret"),
      );
    }
  }

  return (
    <AlertDialog
      open={secret !== null}
      onOpenChange={(open) => {
        if (!open && !deleteSecret.isPending) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("settings.secrets.deleteTitle", { name: secret?.name ?? "" })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("settings.secrets.deleteDescription")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleteSecret.isPending}>
            {t("settings.secrets.cancelButton")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={deleteSecret.isPending}
            onClick={handleDelete}
          >
            {t("settings.secrets.deleteButton")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function SecretsContent() {
  const t = useT();
  const secrets = useSecrets();
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<SecretInfo | null>(null);

  const createAction = (
    <Page.Actions>
      <Button size="sm" onClick={() => setCreateOpen(true)}>
        <Plus size={14} />
        {t("settings.secrets.newSecret")}
      </Button>
    </Page.Actions>
  );
  if (secrets.length === 0) {
    return (
      <>
        {createAction}
        <NoSecrets action={false} />
        <CreateSecretDialog open={createOpen} onOpenChange={setCreateOpen} />
      </>
    );
  }

  const orgSecrets = secrets.filter((s) => s.scope === "organization");
  const userSecrets = secrets.filter((s) => s.scope === "user");

  return (
    <>
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          {t(
            secrets.length === 1
              ? "settings.secrets.secretsCountSingular"
              : "settings.secrets.secretsCountPlural",
            { count: secrets.length },
          )}
        </p>
        {createAction}
      </div>

      {orgSecrets.length > 0 ? (
        <section className="surface p-5">
          <h3 className="text-xs font-medium text-muted-foreground mb-2">
            {t("settings.secrets.sectionOrganization")}
          </h3>
          <div>
            {orgSecrets.map((s) => (
              <SecretRow key={s.id} secret={s} onDelete={setPendingDelete} />
            ))}
          </div>
        </section>
      ) : null}

      {userSecrets.length > 0 ? (
        <section className="surface p-5">
          <h3 className="text-xs font-medium text-muted-foreground mb-2">
            {t("settings.secrets.sectionPrivate")}
          </h3>
          <div>
            {userSecrets.map((s) => (
              <SecretRow key={s.id} secret={s} onDelete={setPendingDelete} />
            ))}
          </div>
        </section>
      ) : null}

      <CreateSecretDialog open={createOpen} onOpenChange={setCreateOpen} />
      <DeleteSecretDialog
        secret={pendingDelete}
        onClose={() => setPendingDelete(null)}
      />
    </>
  );
}

export function OrgSecretsPage() {
  const t = useT();
  return (
    <Page>
      <Page.Content>
        <Page.Container>
          <SettingsPage>
            <Page.Title>{t("settings.nav.secrets")}</Page.Title>
            <ErrorBoundary
              fallback={({ error }) => (
                <ErrorFallback
                  error={error ?? new Error("Failed to load secrets")}
                />
              )}
            >
              <Suspense fallback={<Skeleton className="h-32 w-full" />}>
                <SecretsContent />
              </Suspense>
            </ErrorBoundary>
          </SettingsPage>
        </Page.Container>
      </Page.Content>
    </Page>
  );
}
