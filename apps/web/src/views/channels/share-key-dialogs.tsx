/**
 * Making a share key, and the one time its value is shown. The form says in
 * the creator's terms what the key will do: which labels it reads through,
 * whether it also sends or starts automations, and when it stops working.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "@untitledui/icons";
import { useState } from "react";
import { Alert, AlertDescription } from "@decocms/ui/components/alert.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { Checkbox } from "@decocms/ui/components/checkbox.tsx";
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
import { cn } from "@decocms/ui/lib/utils.ts";
import { CopySnippet } from "@/components/connect/copy-snippet.tsx";
import { useT } from "@/i18n/use-t.ts";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import { studioAddress } from "./connection-dialogs.tsx";
import { LabelChecklist, type LabelKey } from "./sharing.tsx";

/** A new key's value, held only while its dialog is open. */
export interface NewShareKey {
  name: string;
  key: string;
}

/** Days until a key expires; `never` leaves it without an end. */
const EXPIRIES = ["30", "90", "365", "never"] as const;
type Expiry = (typeof EXPIRIES)[number];

export function ShareKeyDialog({
  open,
  onOpenChange,
  keys,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keys: LabelKey[];
  onCreated: (created: NewShareKey) => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [valueIds, setValueIds] = useState<string[]>([]);
  const [canSend, setCanSend] = useState(false);
  const [events, setEvents] = useState(false);
  // A key that never expires is a choice, not what happens by default.
  const [expiry, setExpiry] = useState<Expiry>("90");

  const reset = () => {
    setName("");
    setValueIds([]);
    setCanSend(false);
    setEvents(false);
    setExpiry("90");
  };

  const create = useMutation({
    mutationFn: () =>
      studio.call("CHANNELS_SHARE_KEY_CREATE", {
        name: name.trim(),
        label_value_ids: valueIds,
        can_send: canSend,
        events,
        expires_in_days: expiry === "never" ? undefined : Number(expiry),
      }),
    onSuccess: async (created) => {
      reset();
      onCreated({ name: created.name, key: created.key });
      await queryClient.invalidateQueries({
        queryKey: KEYS.channelsShareKeys(org.id),
      });
    },
  });

  const hasValues = keys.some((k) => k.values.length > 0);
  const ready = name.trim().length > 0 && valueIds.length > 0;
  const access = [
    {
      send: false,
      title: t("channelsSharing.readOnly"),
      hint: t("channelsSharing.form.readOnlyHint"),
    },
    {
      send: true,
      title: t("channelsSharing.readAndSend"),
      hint: t("channelsSharing.form.readAndSendHint"),
    },
  ];

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) create.reset();
        onOpenChange(o);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <form
          className="flex flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) create.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("channelsSharing.form.title")}</DialogTitle>
            <DialogDescription>
              {t("channelsSharing.form.description")}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="share-key-name">
              {t("channelsSharing.form.name")}
            </Label>
            <Input
              id="share-key-name"
              required
              maxLength={64}
              value={name}
              placeholder={t("channelsSharing.form.namePlaceholder")}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium">
              {t("channelsSharing.form.labels")}
            </span>
            <div className="overflow-hidden rounded-lg border">
              <LabelChecklist
                keys={keys}
                className="max-h-60"
                stateOf={(id) => valueIds.includes(id)}
                onToggle={(id) =>
                  setValueIds(
                    valueIds.includes(id)
                      ? valueIds.filter((x) => x !== id)
                      : [...valueIds, id],
                  )
                }
                empty={t("channelsSharing.form.noLabels")}
              />
            </div>
            {hasValues && (
              <p className="text-xs text-muted-foreground">
                {t("channelsSharing.form.labelsHint")}
              </p>
            )}
          </div>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">
              {t("channelsSharing.form.access")}
            </legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {access.map((a) => (
                <label
                  key={String(a.send)}
                  className={cn(
                    "focus-within-ring flex cursor-pointer flex-col gap-1 rounded-lg border px-3 py-2.5 text-sm transition-colors",
                    canSend === a.send
                      ? "border-foreground/40 bg-accent"
                      : "hover:bg-accent/50",
                  )}
                >
                  <input
                    type="radio"
                    name="share-key-access"
                    checked={canSend === a.send}
                    onChange={() => setCanSend(a.send)}
                    className="sr-only"
                  />
                  <span className="font-medium text-foreground">{a.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {a.hint}
                  </span>
                </label>
              ))}
            </div>
            <div className="flex items-start gap-2.5 rounded-lg border px-3 py-2.5">
              <Checkbox
                id="share-key-events"
                className="mt-0.5"
                checked={events}
                onCheckedChange={(checked) => setEvents(checked === true)}
              />
              <label
                htmlFor="share-key-events"
                className="flex cursor-pointer flex-col gap-1 text-sm"
              >
                <span className="font-medium text-foreground">
                  {t("channelsSharing.form.events")}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t("channelsSharing.form.eventsHint")}
                </span>
              </label>
            </div>
          </fieldset>
          <div className="flex flex-col gap-2">
            <Label htmlFor="share-key-expiry">
              {t("channelsSharing.form.expiry")}
            </Label>
            <Select
              value={expiry}
              onValueChange={(value) => {
                const next = EXPIRIES.find((e) => e === value);
                if (next) setExpiry(next);
              }}
            >
              <SelectTrigger id="share-key-expiry" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPIRIES.map((e) => (
                  <SelectItem key={e} value={e}>
                    {e === "never"
                      ? t("channelsSharing.form.never")
                      : e === "365"
                        ? t("channelsSharing.form.year")
                        : t("channelsSharing.form.days", { count: e })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {create.isError && (
            <p role="alert" className="text-sm text-destructive">
              {create.error.message}
            </p>
          )}
          <DialogFooter>
            <Button
              type="submit"
              variant="brand"
              disabled={!ready || create.isPending}
            >
              {create.isPending
                ? t("channelsSharing.form.submitting")
                : t("channelsSharing.form.submit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The key, shown once: closing the dialog drops it. */
export function ShareKeyOnceDialog({
  created,
  onClose,
}: {
  created: NewShareKey | null;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Dialog open={created !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {t("channelsSharing.once.title", { name: created?.name ?? "" })}
          </DialogTitle>
          <DialogDescription>
            {t("channelsSharing.once.description")}
          </DialogDescription>
        </DialogHeader>
        <Alert variant="warning">
          <AlertTriangle />
          <AlertDescription>
            {t("channelsSharing.once.warning")}
          </AlertDescription>
        </Alert>
        {created && (
          <div className="flex flex-col divide-y rounded-lg border">
            <CopySnippet
              label={t("channelsSharing.once.key")}
              code={created.key}
            />
            <CopySnippet
              label={t("channelsSharing.once.address")}
              code={studioAddress()}
            />
          </div>
        )}
        <DialogFooter>
          <Button onClick={onClose}>{t("channelsSharing.once.done")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
