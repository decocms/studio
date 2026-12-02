/**
 * Pairing a WhatsApp number from Studio: the phone number, then the code or
 * QR to confirm on the phone, then the groups to bring in. The pairing lives
 * at the channel's worker; the setup token from the first call is all this
 * screen holds of it.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@decocms/ui/components/button.tsx";
import { Checkbox } from "@decocms/ui/components/checkbox.tsx";
import { DialogFooter } from "@decocms/ui/components/dialog.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import type { StudioToolIO } from "@decocms/shared/tools/tool-io";
import { useT } from "@/i18n/use-t.ts";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";

type Status = StudioToolIO["CHANNELS_CONNECT_STATUS"]["output"]["status"];
type Target = NonNullable<Status["targets"]>[number];
type Connection =
  StudioToolIO["CHANNELS_CONNECT_SELECT"]["output"]["connection"];

/** The worker rotates the QR and reports the scan; it asks for this pace. */
const POLL_MS = 3000;

/** Whether the pairing can still change without the person doing anything here. */
const settling = (status: Status | undefined) =>
  !status ||
  status.state === "starting" ||
  status.state === "pairing" ||
  (status.state === "connected" && !status.targets?.length);

/** WhatsApp shows its code in two halves. */
const spaced = (code: string) =>
  code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;

export function WhatsappConnect({
  onStarted,
  onConnected,
}: {
  /** The pairing began (or was dropped): the dialog hides its other choices. */
  onStarted: (started: boolean) => void;
  onConnected: (connection: Connection) => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [phone, setPhone] = useState("");
  const [setupToken, setSetupToken] = useState<string | null>(null);

  const statusKey = KEYS.channelsConnect(org.id, setupToken ?? "");

  const start = useMutation({
    mutationFn: () =>
      studio.call("CHANNELS_CONNECT_START", {
        source: "whatsapp",
        handle: phone.trim(),
      }),
    onSuccess: ({ setup_token, status }) => {
      queryClient.setQueryData(
        KEYS.channelsConnect(org.id, setup_token),
        status,
      );
      setSetupToken(setup_token);
      onStarted(true);
    },
  });

  const poll = useQuery({
    queryKey: statusKey,
    enabled: setupToken !== null,
    queryFn: async (): Promise<Status> => {
      const { status } = await studio.call("CHANNELS_CONNECT_STATUS", {
        setup_token: setupToken ?? "",
      });
      // A null code means the one already on screen still works.
      const shown = queryClient.getQueryData<Status>(statusKey)?.code ?? null;
      return {
        ...status,
        code: status.code ?? (status.code_error ? null : shown),
      };
    },
    refetchInterval: (query) =>
      !query.state.error && settling(query.state.data) ? POLL_MS : false,
    staleTime: POLL_MS,
    gcTime: 0,
    retry: false,
  });

  const restart = () => {
    setSetupToken(null);
    start.reset();
    onStarted(false);
  };

  if (setupToken === null) {
    return (
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (phone.trim()) start.mutate();
        }}
      >
        <div className="flex flex-col gap-2">
          <Label htmlFor="channel-pair-phone">{t("channels.pair.phone")}</Label>
          <Input
            id="channel-pair-phone"
            type="tel"
            inputMode="tel"
            autoComplete="off"
            required
            maxLength={64}
            placeholder="+55 11 99999-9999"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            {t("channels.pair.phoneHint")}
          </p>
        </div>
        {start.isError && (
          <p role="alert" className="text-sm text-destructive">
            {start.error.message}
          </p>
        )}
        <DialogFooter>
          <Button
            type="submit"
            variant="brand"
            disabled={!phone.trim() || start.isPending}
          >
            {start.isPending
              ? t("channels.pair.starting")
              : t("channels.pair.start")}
          </Button>
        </DialogFooter>
      </form>
    );
  }

  const status = poll.data;
  const failure = poll.isError
    ? poll.error.message
    : status?.state === "failed"
      ? t(`channels.pair.failed.${status.reason ?? "gone"}`)
      : null;

  if (failure) {
    return (
      <div className="flex flex-col gap-5">
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={restart}>
            {t("channels.pair.restart")}
          </Button>
        </DialogFooter>
      </div>
    );
  }

  if (status?.state === "connected" && status.targets?.length) {
    return (
      <GroupPicker
        setupToken={setupToken}
        targets={status.targets}
        onConnected={onConnected}
      />
    );
  }

  if (status?.state === "pairing") {
    return (
      <div className="flex flex-col gap-5">
        {status.code && (
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">
              {t("channels.pair.codeTitle")}
            </p>
            <output className="rounded-lg border bg-muted/40 px-4 py-3 text-center font-mono text-2xl tracking-widest">
              {spaced(status.code)}
            </output>
            <p className="text-xs text-muted-foreground">
              {t("channels.pair.codeHelp")}
            </p>
          </div>
        )}
        {status.code_error && (
          <p role="alert" className="text-sm text-destructive">
            {t("channels.pair.codeError", { reason: status.code_error })}
          </p>
        )}
        {status.qr_data_url && (
          <div className="flex flex-col items-center gap-2">
            <img
              src={status.qr_data_url}
              alt={t("channels.pair.qrAlt")}
              className="size-48 rounded-lg border bg-white p-2"
            />
            <p className="text-xs text-muted-foreground">
              {t("channels.pair.qrHelp")}
            </p>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      role="status"
      className="flex items-center gap-3 text-sm text-muted-foreground"
    >
      <Spinner size="sm" />
      {status?.state === "connected"
        ? t("channels.pair.loadingGroups")
        : (status?.message ?? t("channels.pair.preparing"))}
    </div>
  );
}

function GroupPicker({
  setupToken,
  targets,
  onConnected,
}: {
  setupToken: string;
  targets: Target[];
  onConnected: (connection: Connection) => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState(
    () =>
      new Set(targets.filter((g) => g.selected && !g.blocked).map((g) => g.id)),
  );
  const [query, setQuery] = useState("");
  const [name, setName] = useState("");

  const finish = useMutation({
    mutationFn: () =>
      studio.call("CHANNELS_CONNECT_SELECT", {
        setup_token: setupToken,
        target_ids: [...picked],
        name: name.trim() || undefined,
      }),
    onSuccess: async ({ connection }) => {
      onConnected(connection);
      await queryClient.invalidateQueries({
        queryKey: KEYS.channelsConnections(org.id),
      });
    },
  });

  const needle = query.trim().toLowerCase();
  const shown = needle
    ? targets.filter((g) => (g.name ?? "").toLowerCase().includes(needle))
    : targets;

  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
  };

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (picked.size > 0) finish.mutate();
      }}
    >
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium">{t("channels.pair.groupsTitle")}</p>
        <p className="text-xs text-muted-foreground">
          {t("channels.pair.groupsHint", { count: picked.size })}
        </p>
        <Input
          type="search"
          aria-label={t("channels.pair.searchGroups")}
          placeholder={t("channels.pair.searchGroups")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <ul className="flex max-h-64 flex-col divide-y overflow-y-auto rounded-lg border">
          {shown.length === 0 && (
            <li className="px-3 py-4 text-center text-sm text-muted-foreground">
              {t("channels.pair.noGroups")}
            </li>
          )}
          {shown.map((g) => (
            <li key={g.id}>
              <label className="flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm hover:bg-accent/50">
                <Checkbox
                  checked={picked.has(g.id)}
                  disabled={g.blocked}
                  onCheckedChange={(on) => toggle(g.id, on === true)}
                />
                <span className="min-w-0 flex-1 truncate">
                  {g.name ?? t("channels.pair.unnamedGroup")}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {g.blocked
                    ? t("channels.pair.blocked")
                    : g.size !== null
                      ? t("channels.pair.members", { count: g.size })
                      : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="channel-pair-name">{t("channels.form.name")}</Label>
        <Input
          id="channel-pair-name"
          maxLength={200}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      {finish.isError && (
        <p role="alert" className="text-sm text-destructive">
          {finish.error.message}
        </p>
      )}
      <DialogFooter>
        <Button
          type="submit"
          variant="brand"
          disabled={picked.size === 0 || finish.isPending}
        >
          {finish.isPending
            ? t("channels.form.submitting")
            : t("channels.form.submit")}
        </Button>
      </DialogFooter>
    </form>
  );
}
