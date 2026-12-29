/**
 * A connection's label rules: who takes part in a conversation decides which
 * label it gets, and so which share keys read it. For someone who may share
 * channels; the caller checks.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Edit01, Plus, Trash01 } from "@untitledui/icons";
import { useState } from "react";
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
import { Switch } from "@decocms/ui/components/switch.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { toast } from "@decocms/ui/components/sonner.tsx";
import type { StudioToolIO } from "@decocms/shared/tools/tool-io";
import { usePreferences } from "@/hooks/use-preferences.ts";
import { useT } from "@/i18n/use-t.ts";
import { formatRelativeTime } from "@/lib/format-time";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import {
  LabelChip,
  labelOptions,
  labelText,
  useChannelLabels,
} from "./sharing.tsx";

type Rule = StudioToolIO["CHANNELS_LABEL_RULE_LIST"]["output"]["rules"][number];
type Preview = NonNullable<
  StudioToolIO["CHANNELS_LABEL_RULE_SAVE"]["output"]["to_share"]
>;

/** The stored conversations a change would share, by name, to agree to. */
function SharingPreview({ preview }: { preview: Preview }) {
  const t = useT();
  const more = preview.count - preview.conversations.length;
  return (
    <div role="alert" className="flex flex-col gap-2 text-sm">
      <p className="text-warning">
        {preview.count === 1
          ? t("channelsSharing.rules.confirmOne")
          : t("channelsSharing.rules.confirm", { count: preview.count })}
      </p>
      <ul className="max-h-40 overflow-y-auto rounded-xl border px-3 py-2 text-foreground">
        {preview.conversations.map((c) => (
          <li key={c.id} className="truncate">
            {c.title ?? c.id}
          </li>
        ))}
        {more > 0 && (
          <li className="text-muted-foreground">
            {t("channelsSharing.rules.more", { count: more })}
          </li>
        )}
      </ul>
    </div>
  );
}

export function LabelRulesPanel({
  connectionId,
  onManageLabels,
}: {
  connectionId: string;
  onManageLabels: () => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [{ language }] = usePreferences();
  /** What trusting the participants would share, waiting for a yes. */
  const [opening, setOpening] = useState<Preview | null>(null);
  /** The rule being edited, or `new`; each opens a form of its own. */
  const [editing, setEditing] = useState<Rule | "new" | null>(null);
  // The question stays filled while its dialog closes.
  const [doomed, setDoomed] = useState<Rule | null>(null);
  const [asking, setAsking] = useState(false);

  const rules = useQuery({
    queryKey: KEYS.channelsLabelRules(org.id, connectionId),
    queryFn: () =>
      studio.call("CHANNELS_LABEL_RULE_LIST", { connection_id: connectionId }),
  });
  const trust = useMutation({
    mutationFn: (input: { trusted: boolean; confirm?: string }) =>
      studio.call("CHANNELS_LABEL_RULE_TRUST_SET", {
        connection_id: connectionId,
        trusted: input.trusted,
        confirm_sharing: input.confirm,
      }),
    onSuccess: (result) => {
      setOpening(result.to_share);
      if (result.to_share) return;
      return queryClient.invalidateQueries({ queryKey: KEYS.channels(org.id) });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      studio.call("CHANNELS_LABEL_RULE_DELETE", {
        connection_id: connectionId,
        id,
      }),
    // Conversations lose the label too, so everything under channels is stale.
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: KEYS.channels(org.id) });
      toast.success(t("channelsSharing.rules.deleted"));
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-sm font-medium text-foreground">
            {t("channelsSharing.rules.title")}
          </h3>
          <p className="text-sm text-muted-foreground">
            {t("channelsSharing.rules.description")}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={() => setEditing("new")}
        >
          <Plus size={14} />
          {t("channelsSharing.rules.new")}
        </Button>
      </div>
      {rules.data && (
        <div className="flex items-start gap-3 rounded-xl border px-3 py-2.5">
          <Switch
            id="label-rules-trust"
            className="mt-0.5"
            checked={rules.data.trusted_at !== null}
            disabled={trust.isPending}
            onCheckedChange={(trusted) => trust.mutate({ trusted })}
          />
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor="label-rules-trust">
              {t("channelsSharing.rules.trust")}
            </Label>
            <p className="text-xs text-muted-foreground">
              {t("channelsSharing.rules.trustHint")}
            </p>
            {!rules.data.trusted_at && rules.data.rules.length > 0 && (
              <p className="text-xs text-warning">
                {t("channelsSharing.rules.untrusted")}
              </p>
            )}
          </div>
        </div>
      )}
      {rules.isPending ? (
        <Skeleton className="h-16 w-full rounded-xl" />
      ) : rules.isError ? (
        <p className="text-sm text-destructive">{rules.error.message}</p>
      ) : rules.data.rules.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          {t("channelsSharing.rules.empty")}
        </p>
      ) : (
        <ul className="divide-y rounded-xl border">
          {rules.data.rules.map((r) => (
            <li
              key={r.id}
              className="flex flex-wrap items-center gap-2 px-3 py-2"
            >
              <span className="min-w-0 flex-1 basis-40 truncate font-mono text-sm text-foreground">
                {r.kind === "email_domain" ? `@${r.value}` : r.value}
              </span>
              <LabelChip label={r.label} />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("channelsSharing.rules.edit", { value: r.value })}
                onClick={() => setEditing(r)}
              >
                <Edit01 size={14} />
              </Button>
              <Button
                variant="ghost-destructive"
                size="icon-sm"
                aria-label={t("channelsSharing.rules.delete", {
                  value: r.value,
                })}
                disabled={remove.isPending}
                onClick={() => {
                  setDoomed(r);
                  setAsking(true);
                }}
              >
                <Trash01 size={14} />
              </Button>
            </li>
          ))}
        </ul>
      )}

      {rules.data && rules.data.shares.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            {t("channelsSharing.rules.shares")}
          </summary>
          <ul className="mt-2 max-h-60 divide-y overflow-y-auto rounded-xl border">
            {rules.data.shares.map((s) => (
              <li
                key={`${s.shared_at} ${s.rule_id} ${s.conversation_id} ${s.label}`}
                className="flex flex-col px-3 py-2"
              >
                <span className="truncate text-foreground">
                  {s.title ?? s.conversation_id}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t("channelsSharing.rules.share", {
                    rule: s.value,
                    label: s.label,
                    when: formatRelativeTime(new Date(s.shared_at), language),
                  })}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <AlertDialog
        open={opening !== null}
        onOpenChange={(open) => !open && setOpening(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("channelsSharing.rules.trustTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("channelsSharing.rules.trustHint")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {opening && <SharingPreview preview={opening} />}
          <AlertDialogFooter>
            <AlertDialogCancel>{t("channelsSharing.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                opening &&
                trust.mutate({ trusted: true, confirm: opening.confirm })
              }
            >
              {t("channelsSharing.rules.trustAndShare")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {editing && (
        <RuleDialog
          connectionId={connectionId}
          rule={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onManageLabels={onManageLabels}
        />
      )}

      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("channelsSharing.rules.deleteTitle", {
                value: doomed?.value ?? "",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("channelsSharing.rules.deleteConsequence", {
                label: doomed ? labelText(doomed.label) : "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("channelsSharing.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => doomed && remove.mutate(doomed.id)}
            >
              {t("channelsSharing.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function RuleDialog({
  connectionId,
  rule,
  onClose,
  onManageLabels,
}: {
  connectionId: string;
  rule: Rule | null;
  onClose: () => void;
  onManageLabels: () => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const labels = useChannelLabels();
  const options = labelOptions(labels.data?.keys ?? []);
  const [kind, setKind] = useState<Rule["kind"]>(rule?.kind ?? "email_domain");
  const [value, setValue] = useState(rule?.value ?? "");
  const [labelValueId, setLabelValueId] = useState(rule?.label.value_id ?? "");
  /** Stored conversations it would share, to agree to; any edit asks again. */
  const [toShare, setToShare] = useState<Preview | null>(null);

  const save = useMutation({
    mutationFn: () =>
      studio.call("CHANNELS_LABEL_RULE_SAVE", {
        connection_id: connectionId,
        id: rule?.id,
        kind,
        value: value.trim(),
        label_value_id: labelValueId,
        confirm_sharing: toShare?.confirm,
      }),
    // Stored conversations change with it.
    onSuccess: async (saved) => {
      if (!saved.id) {
        setToShare(saved.to_share);
        return;
      }
      onClose();
      await queryClient.invalidateQueries({ queryKey: KEYS.channels(org.id) });
      toast.success(t("channelsSharing.rules.saved"));
    },
  });
  const ready = !!value.trim() && !!labelValueId;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form
          className="flex flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) save.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {rule
                ? t("channelsSharing.rules.editTitle")
                : t("channelsSharing.rules.new")}
            </DialogTitle>
            <DialogDescription>
              {t("channelsSharing.rules.formDescription")}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="label-rule-kind">
              {t("channelsSharing.rules.participant")}
            </Label>
            <Select
              value={kind}
              onValueChange={(next) => {
                setKind(next === "email" ? "email" : "email_domain");
                setToShare(null);
              }}
            >
              <SelectTrigger id="label-rule-kind" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="email_domain">
                  {t("channelsSharing.rules.domain")}
                </SelectItem>
                <SelectItem value="email">
                  {t("channelsSharing.rules.email")}
                </SelectItem>
              </SelectContent>
            </Select>
            <Input
              aria-label={
                kind === "email"
                  ? t("channelsSharing.rules.email")
                  : t("channelsSharing.rules.domain")
              }
              required
              maxLength={254}
              autoCapitalize="none"
              spellCheck={false}
              placeholder={kind === "email" ? "ana@example.com" : "example.com"}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setToShare(null);
              }}
            />
            <p className="text-xs text-muted-foreground">
              {kind === "email"
                ? t("channelsSharing.rules.emailHint")
                : t("channelsSharing.rules.domainHint")}
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="label-rule-label">
              {t("channelsSharing.rules.label")}
            </Label>
            {labels.isSuccess && options.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t("channelsSharing.noLabelsYet")}
              </p>
            ) : (
              <Select
                value={labelValueId}
                onValueChange={(next) => {
                  setLabelValueId(next);
                  setToShare(null);
                }}
              >
                <SelectTrigger id="label-rule-label" className="w-full">
                  <SelectValue
                    placeholder={t("channelsSharing.rules.pickLabel")}
                  />
                </SelectTrigger>
                <SelectContent>
                  {options.map((o) => (
                    <SelectItem key={o.value_id} value={o.value_id}>
                      {labelText(o)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
          {toShare && <SharingPreview preview={toShare} />}
          {save.isError && (
            <p role="alert" className="text-sm text-destructive">
              {save.error.message}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onManageLabels}>
              {t("channelsSharing.manageLabels")}
            </Button>
            <Button
              type="submit"
              variant="brand"
              disabled={!ready || save.isPending}
            >
              {save.isPending
                ? t("channelsSharing.rules.saving")
                : toShare
                  ? t("channelsSharing.rules.saveAndShare")
                  : t("channelsSharing.rules.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
