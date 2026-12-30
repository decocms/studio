/**
 * Connecting a channel, the token it gets (shown once), and the two things
 * that can't be undone: rotating that token and deleting the connection.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "@untitledui/icons";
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
import { Alert, AlertDescription } from "@decocms/ui/components/alert.tsx";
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
import { toast } from "@decocms/ui/components/sonner.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import type { StudioToolIO } from "@decocms/shared/tools/tool-io";
import { CopySnippet } from "@/components/connect/copy-snippet.tsx";
import { useT } from "@/i18n/use-t.ts";
import { channelConnectionLabel, channelName } from "@/lib/channel-accounts";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import { ChannelMark } from "./channel-mark.tsx";
import { IngestPanel } from "./ingest-panel.tsx";
import { JiraWebhook, useWebhookVerified } from "./jira-panel.tsx";

export type Connection =
  StudioToolIO["CHANNELS_CONNECTION_LIST"]["output"]["connections"][number];

/** What the token dialog shows: the token, and the connection it opens. */
export interface Secret {
  token: string;
  name: string;
  /** A new connection, or a new token for one that was there. */
  rotated: boolean;
}

/** CHANNELS_CONNECTION_CREATE's sources that work once connected: Studio
 *  talks to them itself. */
const SOURCES = ["jira", "chat"] as const;
/** The ones that only give a token, for a worker the organization runs. The
 *  picker shows them when asked. */
const WORKER_SOURCES = [
  "whatsapp",
  "discord",
  "slack",
  "gchat",
  "grain",
  "teams",
] as const;
type Source = (typeof SOURCES)[number] | (typeof WORKER_SOURCES)[number];

/** Where Atlassian makes the API token the Jira form asks for. */
const JIRA_TOKEN_URL =
  "https://id.atlassian.com/manage-profile/security/api-tokens";

export interface ConnectFields {
  externalId: string;
  name: string;
  siteUrl: string;
  email: string;
  apiToken: string;
}

const EMPTY_FIELDS: ConnectFields = {
  externalId: "",
  name: "",
  siteUrl: "",
  email: "",
  apiToken: "",
};

/** A Jira site as typed: a host, with or without `https://`. */
const isSiteUrl = (value: string) => {
  try {
    const url = new URL(
      /^https?:\/\//i.test(value) ? value : `https://${value}`,
    );
    return url.hostname.includes(".");
  } catch {
    return false;
  }
};

/**
 * What the form sends, or null while it can't be sent. A worker's source
 * names its account; Jira sends the site's credential, which the server
 * checks against Jira (its error says what was wrong); a deco.chat bot
 * sends only its name: it is made on its page, with a sign-in.
 */
export function connectInput(
  source: Source,
  fields: ConnectFields,
): StudioToolIO["CHANNELS_CONNECTION_CREATE"]["input"] | null {
  if (source === "chat") {
    const name = fields.name.trim();
    return name ? { source, name } : null;
  }
  if (source === "jira") {
    const site_url = fields.siteUrl.trim();
    const email = fields.email.trim();
    const api_token = fields.apiToken.trim();
    if (!isSiteUrl(site_url) || !/^[^\s@]+@[^\s@]+$/.test(email)) return null;
    if (!api_token) return null;
    return { source, credentials: { site_url, email, api_token } };
  }
  const externalId = fields.externalId.trim();
  if (!externalId) return null;
  return {
    source,
    external_id: externalId,
    name: fields.name.trim() || undefined,
  };
}

/** Where the connection is at its source, beside its name. A deco.chat bot's
 *  id says nothing to a person. */
export const connectionMeta = (c: Connection) =>
  c.virtual || !c.name || c.source === "chat"
    ? channelName(c.source)
    : `${channelName(c.source)} · ${c.external_id}`;

/**
 * All a worker is configured with besides its token: the token names the org
 * and the connection, so the address is Studio's own, the same for every one.
 */
export const studioAddress = () => window.location.origin;

export function ConnectDialog({
  open,
  onOpenChange,
  onCreated,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (secret: Secret) => void;
  /**
   * A Jira site is connected and its boards picked, or a deco.chat bot is
   * made: open it (a bot's setup is on its page).
   */
  onDone?: (connection: Connection) => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [source, setSource] = useState<Source>(SOURCES[0]);
  const [ownWorker, setOwnWorker] = useState(false);
  const [fields, setFields] = useState<ConnectFields>(EMPTY_FIELDS);
  // A Jira site, once connected: the dialog goes on to its webhook and, when
  // Jira has called it, to its boards.
  const [connected, setConnected] = useState<Connection | null>(null);
  const { verified } = useWebhookVerified(connected);
  const input = connectInput(source, fields);
  const set =
    (key: keyof ConnectFields) => (e: { target: { value: string } }) => {
      const { value } = e.target;
      setFields((was) => ({ ...was, [key]: value }));
    };

  const create = useMutation({
    mutationFn: (
      request: StudioToolIO["CHANNELS_CONNECTION_CREATE"]["input"],
    ) => studio.call("CHANNELS_CONNECTION_CREATE", request),
    onSuccess: async ({ connection, token }) => {
      setFields(EMPTY_FIELDS);
      // A worker's source gets a token; Jira and deco.chat get none.
      if (token) {
        onCreated({
          token,
          name: channelConnectionLabel(connection),
          rotated: false,
        });
      } else if (connection.source !== "chat") {
        setConnected(connection);
      }
      await queryClient.invalidateQueries({
        queryKey: KEYS.channelsConnections(org.id),
      });
      if (connection.source === "chat") {
        // Its sign-in is on its page, once the list the page is found in has
        // it.
        close(false);
        onDone?.(connection);
      }
    },
  });

  const close = (o: boolean) => {
    if (!o) {
      create.reset();
      setConnected(null);
    }
    onOpenChange(o);
  };

  if (connected) {
    return (
      <Dialog open={open} onOpenChange={close}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {t(
                verified
                  ? "channels.jira.boardsTitle"
                  : "channels.jira.webhook.registerTitle",
                { name: channelConnectionLabel(connected) },
              )}
            </DialogTitle>
            <DialogDescription>
              {t(
                verified
                  ? "channels.jira.boardsDescription"
                  : "channels.jira.webhook.registerDescription",
              )}
            </DialogDescription>
          </DialogHeader>
          {verified ? (
            <IngestPanel connection={connected} />
          ) : (
            <JiraWebhook connection={connected} />
          )}
          <DialogFooter>
            <Button
              variant={verified ? "default" : "outline"}
              onClick={() => {
                close(false);
                onDone?.(connected);
              }}
            >
              {t(
                verified
                  ? "channels.token.done"
                  : "channels.jira.webhook.later",
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <form
          className="flex flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (input) create.mutate(input);
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("channels.form.title")}</DialogTitle>
            <DialogDescription>
              {t(
                source === "jira"
                  ? "channels.jira.formDescription"
                  : source === "chat"
                    ? "channels.chat.formDescription"
                    : "channels.form.description",
              )}
            </DialogDescription>
          </DialogHeader>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">
              {t("channels.form.source")}
            </legend>
            <div
              className={cn(
                "grid grid-cols-2 gap-2",
                ownWorker && "sm:grid-cols-3",
              )}
            >
              {[...SOURCES, ...(ownWorker ? WORKER_SOURCES : [])].map((s) => (
                <label
                  key={s}
                  className={cn(
                    "focus-within-ring flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2.5 text-sm transition-colors",
                    source === s
                      ? "border-foreground/40 bg-accent font-medium"
                      : "hover:bg-accent/50",
                  )}
                >
                  <input
                    type="radio"
                    name="channel-source"
                    value={s}
                    checked={source === s}
                    onChange={() => {
                      setSource(s);
                      create.reset();
                    }}
                    className="sr-only"
                  />
                  <ChannelMark source={s} className="size-6" />
                  <span className="truncate">{channelName(s)}</span>
                </label>
              ))}
            </div>
            {!ownWorker && (
              <button
                type="button"
                onClick={() => setOwnWorker(true)}
                className="focus-ring self-start rounded text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
              >
                {t("channels.form.ownWorker")}
              </button>
            )}
          </fieldset>
          {source === "jira" ? (
            <>
              <div className="flex flex-col gap-2">
                <Label htmlFor="channel-jira-site">
                  {t("channels.jira.siteUrl")}
                </Label>
                <Input
                  id="channel-jira-site"
                  required
                  maxLength={255}
                  placeholder="example.atlassian.net"
                  value={fields.siteUrl}
                  onChange={set("siteUrl")}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="channel-jira-email">
                  {t("channels.jira.email")}
                </Label>
                <Input
                  id="channel-jira-email"
                  type="email"
                  required
                  maxLength={320}
                  autoComplete="off"
                  value={fields.email}
                  onChange={set("email")}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="channel-jira-token">
                  {t("channels.jira.apiToken")}
                </Label>
                <Input
                  id="channel-jira-token"
                  type="password"
                  required
                  maxLength={1000}
                  autoComplete="off"
                  value={fields.apiToken}
                  onChange={set("apiToken")}
                />
                <p className="text-xs text-muted-foreground">
                  {t("channels.jira.apiTokenHint")}{" "}
                  <a
                    href={JIRA_TOKEN_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-foreground underline underline-offset-2"
                  >
                    {t("channels.jira.createToken")}
                  </a>
                </p>
              </div>
            </>
          ) : source === "chat" ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor="channel-name">{t("channels.chat.name")}</Label>
              <Input
                id="channel-name"
                required
                maxLength={40}
                value={fields.name}
                onChange={set("name")}
              />
              <p className="text-xs text-muted-foreground">
                {t("channels.chat.nameHint")}
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-2">
                <Label htmlFor="channel-external-id">
                  {t("channels.form.externalId")}
                </Label>
                <Input
                  id="channel-external-id"
                  required
                  maxLength={512}
                  value={fields.externalId}
                  onChange={set("externalId")}
                />
                <p className="text-xs text-muted-foreground">
                  {t("channels.form.externalIdHint")}
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="channel-name">{t("channels.form.name")}</Label>
                <Input
                  id="channel-name"
                  maxLength={200}
                  value={fields.name}
                  onChange={set("name")}
                />
              </div>
            </>
          )}
          {create.isError && (
            <p role="alert" className="text-sm text-destructive">
              {create.error.message}
            </p>
          )}
          <DialogFooter>
            <Button
              type="submit"
              variant="brand"
              disabled={!input || create.isPending}
            >
              {create.isPending
                ? t("channels.form.submitting")
                : t("channels.form.submit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Adding a channel with a key someone gave: the key is all it takes, so
 * there is no source to pick and no token to hand to a worker afterwards.
 */
export function AddWithKeyDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [key, setKey] = useState("");
  const [name, setName] = useState("");

  const add = useMutation({
    mutationFn: () =>
      studio.call("CHANNELS_CONNECTION_ADD", {
        key: key.trim(),
        name: name.trim() || undefined,
      }),
    onSuccess: async ({ connections }) => {
      setKey("");
      setName("");
      onOpenChange(false);
      toast.success(
        connections.length === 1
          ? t("channels.addKey.addedOne")
          : t("channels.addKey.added", { count: connections.length }),
      );
      await queryClient.invalidateQueries({
        queryKey: KEYS.channelsConnections(org.id),
      });
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) {
          add.reset();
          setKey("");
        }
        onOpenChange(o);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <form
          className="flex flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (key.trim()) add.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("channels.addKey.title")}</DialogTitle>
            <DialogDescription>
              {t("channels.addKey.description")}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="channel-key">{t("channels.addKey.key")}</Label>
            <Input
              id="channel-key"
              type="password"
              autoComplete="off"
              required
              maxLength={512}
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t("channels.addKey.keyHint")}
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="channel-key-name">{t("channels.form.name")}</Label>
            <Input
              id="channel-key-name"
              maxLength={200}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          {add.isError && (
            <p role="alert" className="text-sm text-destructive">
              {add.error.message}
            </p>
          )}
          <DialogFooter>
            <Button
              type="submit"
              variant="brand"
              disabled={!key.trim() || add.isPending}
            >
              {add.isPending
                ? t("channels.addKey.submitting")
                : t("channels.addKey.submit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The ingestion token, shown once: closing the dialog drops it. With it,
 * Studio's address, so the two travel together.
 */
export function TokenOnceDialog({
  secret,
  onClose,
}: {
  secret: Secret | null;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Dialog open={secret !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {secret?.rotated
              ? t("channels.token.rotatedTitle", { name: secret.name })
              : t("channels.token.title", { name: secret?.name ?? "" })}
          </DialogTitle>
          <DialogDescription>
            {t("channels.token.description")}
          </DialogDescription>
        </DialogHeader>
        <Alert variant="warning">
          <AlertTriangle />
          <AlertDescription>{t("channels.token.once")}</AlertDescription>
        </Alert>
        {secret && (
          <div className="flex flex-col divide-y rounded-lg border">
            <CopySnippet
              label={t("channels.token.token")}
              code={secret.token}
            />
            <CopySnippet
              label={t("channels.token.studioAddress")}
              code={studioAddress()}
            />
          </div>
        )}
        <DialogFooter>
          <Button onClick={onClose}>{t("channels.token.done")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Rotate or delete, asked first. Rotating hands the new token to `onToken`;
 * deleting drops everything under the org's channels key and calls
 * `onDeleted` (the screen leaves a connection that is gone).
 */
export function ConnectionConfirm({
  action,
  connection,
  onClose,
  onToken,
  onDeleted,
}: {
  action: "rotate" | "delete" | null;
  connection: Connection | null;
  onClose: () => void;
  onToken: (secret: Secret) => void;
  onDeleted?: () => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const name = connection ? channelConnectionLabel(connection) : "";

  const rotate = useMutation({
    mutationFn: (id: string) =>
      studio.call("CHANNELS_CONNECTION_ROTATE_TOKEN", { id }),
    onSuccess: ({ token }) => onToken({ token, name, rotated: true }),
    onError: (error: Error) => toast.error(error.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      studio.call("CHANNELS_CONNECTION_DELETE", { id }),
    onSuccess: async () => {
      onDeleted?.();
      await queryClient.invalidateQueries({ queryKey: KEYS.channels(org.id) });
      toast.success(t("channels.deleted"));
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <AlertDialog open={action !== null} onOpenChange={(o) => !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {action === "delete"
              ? t("channels.delete.title", { name })
              : t("channels.rotate.title", { name })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {action === "delete"
              ? t("channels.delete.description")
              : t("channels.rotate.description")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("channels.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant={action === "delete" ? "destructive" : "default"}
            onClick={() => {
              if (!connection) return;
              if (action === "delete") remove.mutate(connection.id);
              else rotate.mutate(connection.id);
            }}
          >
            {action === "delete"
              ? t("channels.delete")
              : t("channels.rotateToken")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
