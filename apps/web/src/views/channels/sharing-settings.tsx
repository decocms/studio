/**
 * Channels → Labels and sharing: the org's label keys and values, and the
 * viewer's share keys. Deleting a label and revoking a key are asked first,
 * with what follows from each stated before it happens.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Key01, Plus, Trash01 } from "@untitledui/icons";
import { type ReactNode, useState } from "react";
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
import { Badge } from "@decocms/ui/components/badge.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { toast } from "@decocms/ui/components/sonner.tsx";
import { usePreferences } from "@/hooks/use-preferences.ts";
import { useT } from "@/i18n/use-t.ts";
import { formatRelativeTime } from "@/lib/format-time";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import {
  type NewShareKey,
  ShareKeyDialog,
  ShareKeyOnceDialog,
} from "./share-key-dialogs.tsx";
import {
  LabelChip,
  type LabelKey,
  labelOptions,
  labelText,
  type ShareKey,
  useChannelLabels,
  useShareKeys,
  useSharingAccess,
} from "./sharing.tsx";

/** What a delete is about to remove, held while its question is open. */
type Doomed =
  | { kind: "value"; id: string; label: string; valueIds: string[] }
  | {
      kind: "key";
      id: string;
      label: string;
      count: number;
      valueIds: string[];
    };

function Section({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            {description}
          </p>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export function SharingSettings() {
  const t = useT();
  const { canShare, canManageLabels } = useSharingAccess();
  const labels = useChannelLabels();
  const shareKeys = useShareKeys(canShare);
  const keys = labels.data?.keys ?? [];
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<NewShareKey | null>(null);

  return (
    <div className="flex flex-col gap-10 pb-10">
      <Section
        title={t("channelsSharing.labelsTitle")}
        description={t("channelsSharing.labelsDescription")}
      >
        {labels.isPending ? (
          <Skeleton className="h-24 w-full rounded-xl" />
        ) : labels.isError ? (
          <p className="text-sm text-destructive">{labels.error.message}</p>
        ) : (
          <LabelsEditor
            keys={keys}
            shareKeys={shareKeys.data?.keys ?? []}
            canManage={canManageLabels}
          />
        )}
      </Section>

      <Section
        title={t("channelsSharing.keysTitle")}
        description={t("channelsSharing.keysDescription")}
        action={
          canShare && (
            <Button
              size="sm"
              variant="brand"
              className="shrink-0"
              onClick={() => setCreating(true)}
            >
              <Plus size={14} />
              {t("channelsSharing.newShareKey")}
            </Button>
          )
        }
      >
        {!canShare ? (
          <p className="text-sm text-muted-foreground">
            {t("channelsSharing.keysNeedShare")}
          </p>
        ) : shareKeys.isPending ? (
          <Skeleton className="h-16 w-full rounded-xl" />
        ) : shareKeys.isError ? (
          <p className="text-sm text-destructive">{shareKeys.error.message}</p>
        ) : (
          <ShareKeyList keys={shareKeys.data.keys} labelKeys={keys} />
        )}
      </Section>

      <ShareKeyDialog
        open={creating}
        onOpenChange={setCreating}
        keys={keys}
        onCreated={(key) => {
          setCreating(false);
          setCreated(key);
        }}
      />
      <ShareKeyOnceDialog created={created} onClose={() => setCreated(null)} />
    </div>
  );
}

function LabelsEditor({
  keys,
  shareKeys,
  canManage,
}: {
  keys: LabelKey[];
  /** The organization's share keys, to say which ones a delete cuts off. */
  shareKeys: ShareKey[];
  canManage: boolean;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  // The question stays filled while its dialog closes.
  const [doomed, setDoomed] = useState<Doomed | null>(null);
  const [asking, setAsking] = useState(false);

  const create = useMutation({
    mutationFn: (input: { key: string; value?: string }) =>
      studio.call("CHANNELS_LABEL_CREATE", input),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: KEYS.channelsLabels(org.id) }),
    onError: (error: Error) => toast.error(error.message),
  });
  const remove = useMutation({
    mutationFn: (target: Doomed) =>
      studio.call(
        "CHANNELS_LABEL_DELETE",
        target.kind === "value"
          ? { value_id: target.id }
          : { key_id: target.id },
      ),
    // Conversations lose the label too, so everything under channels is stale.
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: KEYS.channels(org.id) });
      toast.success(t("channelsSharing.labelDeleted"));
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const ask = (target: Doomed) => {
    setDoomed(target);
    setAsking(true);
  };
  const cutOff = doomed
    ? shareKeys.filter((k) =>
        k.label_value_ids.some((id) => doomed.valueIds.includes(id)),
      )
    : [];

  return (
    <div className="flex flex-col gap-3">
      {keys.length === 0 && (
        <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          {t("channelsSharing.labelsEmpty")}
        </p>
      )}
      {keys.map((k) => (
        <div key={k.id} className="flex flex-col gap-3 rounded-xl border p-4">
          <div className="flex items-center gap-2">
            <span className="min-w-0 truncate font-mono text-sm font-medium text-foreground">
              {k.key}
            </span>
            <span className="flex-1 text-xs text-muted-foreground">
              {k.values.length === 1
                ? t("channelsSharing.valuesCountOne")
                : t("channelsSharing.valuesCount", { count: k.values.length })}
            </span>
            {canManage && (
              <Button
                variant="ghost-destructive"
                size="sm"
                onClick={() =>
                  ask({
                    kind: "key",
                    id: k.id,
                    label: k.key,
                    count: k.values.length,
                    valueIds: k.values.map((v) => v.id),
                  })
                }
              >
                <Trash01 size={14} />
                {t("channelsSharing.deleteKey")}
              </Button>
            )}
          </div>
          {k.values.length > 0 && (
            <ul className="flex flex-wrap gap-1.5">
              {k.values.map((v) => (
                <li key={v.id} className="max-w-full min-w-0">
                  <LabelChip
                    label={{ key: k.key, value: v.value }}
                    onRemove={
                      canManage
                        ? () =>
                            ask({
                              kind: "value",
                              id: v.id,
                              label: labelText({ key: k.key, value: v.value }),
                              valueIds: [v.id],
                            })
                        : undefined
                    }
                  />
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <AddValue
              disabled={create.isPending}
              onAdd={(value) => create.mutateAsync({ key: k.key, value })}
            />
          )}
        </div>
      ))}

      {canManage ? (
        <form
          className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed p-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const key = newKey.trim();
            if (!key) return;
            await create.mutateAsync({
              key,
              value: newValue.trim() || undefined,
            });
            setNewKey("");
            setNewValue("");
          }}
        >
          <Input
            size="sm"
            aria-label={t("channelsSharing.newKey")}
            placeholder={t("channelsSharing.keyPlaceholder")}
            maxLength={64}
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
            className="min-w-40 flex-1"
          />
          <Input
            size="sm"
            aria-label={t("channelsSharing.valuePlaceholder")}
            placeholder={t("channelsSharing.valuePlaceholder")}
            maxLength={200}
            value={newValue}
            onChange={(e) => setNewValue(e.target.value)}
            className="min-w-40 flex-1"
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={!newKey.trim() || create.isPending}
          >
            <Plus size={14} />
            {t("channelsSharing.newKey")}
          </Button>
        </form>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t("channelsSharing.labelsReadOnly")}
        </p>
      )}

      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {doomed?.kind === "key"
                ? t("channelsSharing.deleteKeyTitle", {
                    key: doomed.label,
                    count: doomed.count,
                  })
                : t("channelsSharing.deleteValueTitle", {
                    label: doomed?.label ?? "",
                  })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("channelsSharing.deleteConsequence")}
              {cutOff.length > 0 &&
                ` ${t("channelsSharing.deleteAffectsKeys", {
                  names: cutOff.map((k) => k.name).join(", "),
                })}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("channelsSharing.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => doomed && remove.mutate(doomed)}
            >
              {t("channelsSharing.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function AddValue({
  disabled,
  onAdd,
}: {
  disabled: boolean;
  onAdd: (value: string) => Promise<unknown>;
}) {
  const t = useT();
  const [value, setValue] = useState("");
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        const next = value.trim();
        if (!next) return;
        await onAdd(next);
        setValue("");
      }}
    >
      <Input
        size="sm"
        aria-label={t("channelsSharing.addValuePlaceholder")}
        placeholder={t("channelsSharing.addValuePlaceholder")}
        maxLength={200}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="max-w-64"
      />
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={!value.trim() || disabled}
      >
        {t("channelsSharing.add")}
      </Button>
    </form>
  );
}

function ShareKeyList({
  keys,
  labelKeys,
}: {
  keys: ShareKey[];
  labelKeys: LabelKey[];
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [{ language }] = usePreferences();
  const [target, setTarget] = useState<ShareKey | null>(null);
  const [asking, setAsking] = useState(false);
  const options = labelOptions(labelKeys);
  const ago = (iso: string) => formatRelativeTime(new Date(iso), language);

  const revoke = useMutation({
    mutationFn: (id: string) =>
      studio.call("CHANNELS_SHARE_KEY_REVOKE", { id }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: KEYS.channelsShareKeys(org.id),
      });
      toast.success(t("channelsSharing.revoked"));
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <div className="flex flex-col gap-3">
      {keys.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          {t("channelsSharing.keysEmpty")}
        </p>
      ) : (
        <ul className="divide-y rounded-xl border">
          {keys.map((k) => {
            const known = options.filter((o) =>
              k.label_value_ids.includes(o.value_id),
            );
            const gone = k.label_value_ids.length - known.length;
            const expired =
              k.expires_at !== null && new Date(k.expires_at) < new Date();
            return (
              <li key={k.id} className="flex items-start gap-3 p-4">
                <Key01 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 truncate text-sm font-medium text-foreground">
                      {k.name}
                    </span>
                    <Badge variant={k.can_send ? "warning" : "muted"}>
                      {k.can_send
                        ? t("channelsSharing.readAndSend")
                        : t("channelsSharing.readOnly")}
                    </Badge>
                    {k.events && (
                      <Badge variant="info">
                        {t("channelsSharing.events")}
                      </Badge>
                    )}
                    {expired && (
                      <Badge variant="destructive">
                        {t("channelsSharing.expired", {
                          time: ago(k.expires_at ?? ""),
                        })}
                      </Badge>
                    )}
                  </div>
                  {known.length === 0 ? (
                    <p className="text-sm text-destructive">
                      {t("channelsSharing.readsNothing")}
                    </p>
                  ) : (
                    <ul className="flex flex-wrap gap-1.5">
                      {known.map((o) => (
                        <li key={o.value_id} className="max-w-full min-w-0">
                          <LabelChip label={o} />
                        </li>
                      ))}
                      {gone > 0 && (
                        <li>
                          <Badge variant="muted" size="lg">
                            {t("channelsSharing.deletedLabel")}
                          </Badge>
                        </li>
                      )}
                    </ul>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {[
                      t("channelsSharing.createdBy", {
                        name:
                          k.created_by?.name ||
                          k.created_by?.email ||
                          t("channelsSharing.unknownMember"),
                      }),
                      k.created_at ? ago(k.created_at) : null,
                      expired
                        ? null
                        : k.expires_at
                          ? t("channelsSharing.expires", {
                              time: ago(k.expires_at),
                            })
                          : t("channelsSharing.neverExpires"),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <Button
                  variant="ghost-destructive"
                  size="sm"
                  onClick={() => {
                    setTarget(k);
                    setAsking(true);
                  }}
                >
                  {t("channelsSharing.revoke")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        {t("channelsSharing.keysOwnOnly")}
      </p>

      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("channelsSharing.revokeTitle", { name: target?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("channelsSharing.revokeDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("channelsSharing.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => target && revoke.mutate(target.id)}
            >
              {t("channelsSharing.revoke")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
