/**
 * A deco.chat connection's setup. One connection is one bot: it is installed
 * in deco.chat with the connection's webhook URL, and deco.chat then shows
 * its id, token and signing secret once, which are saved here. The reader is
 * the person whose deco.chat login Studio reads the bot's rooms with; without
 * one, a room shows only the lines sent to the bot. Two reply settings, both
 * off until set: a welcome line for a room the bot joins, and the email
 * domains the bot answers, checked on everyone in the room or on each line's
 * author. All of it goes through the provider's
 * actions: `setup_status`, `save_bot`, `connect_reader`, `disconnect_reader`
 * and `save_settings`.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, LinkExternal01 } from "@untitledui/icons";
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
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@decocms/ui/components/collapsible.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import {
  RadioGroup,
  RadioGroupItem,
} from "@decocms/ui/components/radio-group.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { toast } from "@decocms/ui/components/sonner.tsx";
import { Switch } from "@decocms/ui/components/switch.tsx";
import { Textarea } from "@decocms/ui/components/textarea.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { CopySnippet } from "@/components/connect/copy-snippet.tsx";
import type { OrgMemberRow } from "@/components/sections-editor/conflict-author";
import { useMembersQuery } from "@/hooks/use-members.ts";
import { usePreferences } from "@/hooks/use-preferences.ts";
import { useT } from "@/i18n/use-t.ts";
import { formatRelativeTime } from "@/lib/format-time";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import type { Connection } from "./connection-dialogs.tsx";

/** What `setup_status` answers. */
export interface ChatSetup {
  webhook_url: string;
  bot_saved: boolean;
  bot_id: string | null;
  reader_connected: boolean;
  /** The Studio user who connected the reader, when the API kept it. */
  reader_connected_by?: string | null;
  reader_connected_at?: string | null;
  /** The welcome line; null (or absent from an older API): off. */
  welcome_message?: string | null;
  /** The email domains answered; null (or absent): anyone's lines. */
  allowed_email_domains?: string[] | null;
  /** Who must be at those domains; absent (an older API): `room`. */
  allowlist_mode?: AllowlistMode;
}

/** Everyone in the room (the default), or each line's author. */
type AllowlistMode = "room" | "author";
const ALLOWLIST_MODES: readonly AllowlistMode[] = ["room", "author"];

export interface BotFields {
  botId: string;
  token: string;
  signingSecret: string;
}

const EMPTY_BOT: BotFields = { botId: "", token: "", signingSecret: "" };

/** deco.chat's bot ids: 16 lowercase hex characters. */
const BOT_ID = /^[0-9a-f]{16}$/;
/** The shortest signing secret `save_bot` takes (deco.chat's have 43). */
const MIN_SIGNING_SECRET = 32;

interface ReplyFields {
  welcomeOn: boolean;
  welcome: string;
  allowlistOn: boolean;
  /** As typed: domains split by commas, spaces or lines. */
  domains: string;
  allowlistMode: AllowlistMode;
}

/** The longest welcome line `save_settings` takes. */
const MAX_WELCOME = 2_000;
const MAX_DOMAINS = 30;
/** The most domains deco.chat checks a room for with the bot's token. */
const MAX_BOT_CHECK_DOMAINS = 10;
const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

function replyFieldsOf(setup: ChatSetup): ReplyFields {
  return {
    welcomeOn: !!setup.welcome_message,
    welcome: setup.welcome_message ?? "",
    allowlistOn: !!setup.allowed_email_domains?.length,
    domains: (setup.allowed_email_domains ?? []).join(", "),
    allowlistMode: setup.allowlist_mode === "author" ? "author" : "room",
  };
}

/** The typed domains, lowercase and without a leading `@`, each once. */
function domainsOf(typed: string): string[] {
  return [
    ...new Set(
      typed
        .split(/[\s,;]+/)
        .map((d) => d.trim().toLowerCase().replace(/^@+/, ""))
        .filter(Boolean),
    ),
  ];
}

/**
 * `save_settings`' arguments, or null while the form can't be sent: a
 * setting switched on needs its text, and every domain must be one. The
 * allowlist's mode goes with the allowlist on; off, the saved one stays.
 */
export function saveSettingsInput(fields: ReplyFields): {
  welcome_message: string | null;
  allowed_email_domains: string[] | null;
  allowlist_mode?: AllowlistMode;
} | null {
  const welcome = fields.welcome.trim();
  if (fields.welcomeOn && (!welcome || welcome.length > MAX_WELCOME)) {
    return null;
  }
  const domains = domainsOf(fields.domains);
  if (
    fields.allowlistOn &&
    (domains.length === 0 ||
      domains.length > MAX_DOMAINS ||
      !domains.every((d) => DOMAIN.test(d)))
  ) {
    return null;
  }
  return {
    welcome_message: fields.welcomeOn ? welcome : null,
    allowed_email_domains: fields.allowlistOn ? domains : null,
    ...(fields.allowlistOn ? { allowlist_mode: fields.allowlistMode } : {}),
  };
}

/** `save_bot`'s arguments, trimmed, or null while the form can't be sent. */
export function saveBotInput(fields: BotFields): {
  bot_id: string;
  token: string;
  signing_secret: string;
} | null {
  const bot_id = fields.botId.trim();
  const token = fields.token.trim();
  const signing_secret = fields.signingSecret.trim();
  if (!BOT_ID.test(bot_id)) return null;
  if (token.length < 8 || signing_secret.length < MIN_SIGNING_SECRET) {
    return null;
  }
  return { bot_id, token, signing_secret };
}

function useChatSetup(connectionId: string) {
  const { org } = useProjectContext();
  const studio = useStudioTools();
  return useQuery({
    queryKey: KEYS.channelsChatSetup(org.id, connectionId),
    queryFn: async () => {
      const { result } = await studio.call("CHANNELS_ACTION_CALL", {
        connection_id: connectionId,
        tool: "setup_status",
        arguments: {},
      });
      return result as ChatSetup;
    },
    // The reader signs in in another tab: back here, the status is read
    // again, however fresh it was.
    refetchOnWindowFocus: "always",
  });
}

/** For someone with `channels:manage`; the caller checks. */
export function ChatPanel({ connection }: { connection: Connection }) {
  const t = useT();
  const setup = useChatSetup(connection.id);

  return (
    <section className="flex flex-col gap-3">
      <div>
        <h3 className="text-sm font-medium text-foreground">
          {t("channels.chat.setupTitle")}
        </h3>
        <p className="text-sm text-muted-foreground">
          {t("channels.chat.setupDescription")}
        </p>
      </div>
      {setup.isPending ? (
        <Skeleton className="h-40 w-full" />
      ) : setup.isError ? (
        <p className="text-sm text-destructive">
          {setup.error.message}{" "}
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => void setup.refetch()}
          >
            {t("channels.retry")}
          </button>
        </p>
      ) : (
        <>
          <SetupStatus setup={setup.data} />
          <Bot connection={connection} setup={setup.data} />
          <ReaderSetup connection={connection} setup={setup.data} />
          {setup.data.bot_saved && (
            <ReplySettings connection={connection} setup={setup.data} />
          )}
        </>
      )}
    </section>
  );
}

function Dot({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full",
        on ? "bg-success" : "bg-muted-foreground/40",
      )}
    />
  );
}

function SetupStatus({ setup }: { setup: ChatSetup }) {
  const t = useT();
  return (
    <dl className="divide-y rounded-xl border text-sm">
      <div className="flex items-center justify-between gap-4 px-4 py-2.5">
        <dt className="text-muted-foreground">{t("channels.chat.botLabel")}</dt>
        <dd className="flex min-w-0 items-center gap-2 text-foreground">
          <Dot on={setup.bot_saved} />
          <span className="truncate">
            {setup.bot_saved && setup.bot_id
              ? t("channels.chat.botSaved", { id: setup.bot_id })
              : t("channels.chat.botNotSaved")}
          </span>
        </dd>
      </div>
      <div className="flex items-center justify-between gap-4 px-4 py-2.5">
        <dt className="text-muted-foreground">
          {t("channels.chat.readerLabel")}
        </dt>
        <dd className="flex min-w-0 items-center gap-2 text-foreground">
          <Dot on={setup.reader_connected} />
          <span className="truncate">
            {setup.reader_connected
              ? t("channels.chat.readerOn")
              : t("channels.chat.readerOff")}
          </span>
        </dd>
      </div>
    </dl>
  );
}

function Bot({
  connection,
  setup,
}: {
  connection: Connection;
  setup: ChatSetup;
}) {
  const t = useT();
  // Saved once, the form is a rotation and folds away until asked for.
  const [open, setOpen] = useState(false);

  if (!setup.bot_saved) {
    return (
      <div className="flex flex-col gap-3 rounded-xl border px-4 py-3">
        <Install webhookUrl={setup.webhook_url} />
        <BotForm connectionId={connection.id} saved={false} />
      </div>
    );
  }
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-xl border"
    >
      <CollapsibleTrigger className="focus-ring group flex w-full items-center gap-2 rounded-xl px-4 py-3 text-left">
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">
            {t("channels.chat.replaceTitle")}
          </span>
          <span className="block text-sm text-muted-foreground">
            {t("channels.chat.replaceDescription")}
          </span>
        </span>
        <ChevronDown
          size={16}
          className="shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-3 border-t px-4 py-3">
          <Install webhookUrl={setup.webhook_url} />
          <BotForm
            connectionId={connection.id}
            saved
            onSaved={() => setOpen(false)}
          />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The webhook URL, and where it goes in deco.chat. */
function Install({ webhookUrl }: { webhookUrl: string }) {
  const t = useT();
  return (
    <>
      <div className="rounded-lg border">
        <CopySnippet label={t("channels.chat.webhookUrl")} code={webhookUrl} />
      </div>
      <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-sm text-muted-foreground">
        <li>{t("channels.chat.step1")}</li>
        <li>{t("channels.chat.step2")}</li>
        <li>{t("channels.chat.step3")}</li>
      </ol>
    </>
  );
}

function BotForm({
  connectionId,
  saved,
  onSaved,
}: {
  connectionId: string;
  saved: boolean;
  onSaved?: () => void;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [fields, setFields] = useState<BotFields>(EMPTY_BOT);
  const input = saveBotInput(fields);
  const set = (key: keyof BotFields) => (e: { target: { value: string } }) => {
    const { value } = e.target;
    setFields((was) => ({ ...was, [key]: value }));
  };

  const save = useMutation({
    mutationFn: (args: NonNullable<ReturnType<typeof saveBotInput>>) =>
      studio.call("CHANNELS_ACTION_CALL", {
        connection_id: connectionId,
        tool: "save_bot",
        arguments: args,
      }),
    onSuccess: async () => {
      // The token and the secret leave the page once saved.
      setFields(EMPTY_BOT);
      toast.success(t("channels.chat.botSavedToast"));
      onSaved?.();
      await queryClient.invalidateQueries({
        queryKey: KEYS.channelsChatSetup(org.id, connectionId),
      });
    },
  });

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (input) save.mutate(input);
      }}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor={`chat-bot-id-${connectionId}`}>
          {t("channels.chat.botId")}
        </Label>
        <Input
          id={`chat-bot-id-${connectionId}`}
          required
          maxLength={64}
          autoComplete="off"
          spellCheck={false}
          placeholder="0123456789abcdef"
          className="font-mono"
          value={fields.botId}
          onChange={set("botId")}
        />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor={`chat-bot-token-${connectionId}`}>
          {t("channels.chat.botToken")}
        </Label>
        <Input
          id={`chat-bot-token-${connectionId}`}
          type="password"
          required
          maxLength={1000}
          autoComplete="new-password"
          data-1p-ignore
          data-lpignore="true"
          value={fields.token}
          onChange={set("token")}
        />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor={`chat-bot-secret-${connectionId}`}>
          {t("channels.chat.signingSecret")}
        </Label>
        <Input
          id={`chat-bot-secret-${connectionId}`}
          type="password"
          required
          maxLength={1000}
          autoComplete="new-password"
          data-1p-ignore
          data-lpignore="true"
          value={fields.signingSecret}
          onChange={set("signingSecret")}
        />
        <p className="text-xs text-muted-foreground">
          {t("channels.chat.secretHint")}
        </p>
      </div>
      {save.isError && (
        <p role="alert" className="text-sm text-destructive">
          {save.error.message}
        </p>
      )}
      <div>
        <Button
          type="submit"
          size="sm"
          variant={saved ? "outline" : "brand"}
          disabled={!input || save.isPending}
        >
          {save.isPending
            ? t("channels.chat.saving")
            : saved
              ? t("channels.chat.replaceBot")
              : t("channels.chat.saveBot")}
        </Button>
      </div>
    </form>
  );
}

function ReaderSetup({
  connection,
  setup,
}: {
  connection: Connection;
  setup: ChatSetup;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [{ language }] = usePreferences();
  const [confirming, setConfirming] = useState(false);
  // The last sign-in link, until it expires: shown when the new tab didn't
  // open, or while no reader is connected yet.
  const [link, setLink] = useState<{ url: string; blocked: boolean } | null>(
    null,
  );
  const showLink = !!link && (link.blocked || !setup.reader_connected);
  const by = setup.reader_connected_by ?? null;
  const members: readonly OrgMemberRow[] =
    useMembersQuery({ enabled: !!by }).data?.data?.members ?? [];
  const byName = by
    ? (members.find((m) => m.userId === by)?.user?.name ?? null)
    : null;
  const at = setup.reader_connected_at ?? null;
  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: KEYS.channelsChatSetup(org.id, connection.id),
    });

  const connect = useMutation({
    mutationFn: async (tab: Window | null) => {
      const { result } = await studio.call("CHANNELS_ACTION_CALL", {
        connection_id: connection.id,
        tool: "connect_reader",
        arguments: {},
      });
      const { authorize_url, expires_in_s } = result as {
        authorize_url: string;
        expires_in_s?: number;
      };
      return { url: authorize_url, ttlS: expires_in_s ?? 600, tab };
    },
    onSuccess: ({ url, ttlS, tab }) => {
      setLink({ url, blocked: !tab });
      // Past its lifetime the link is dead: drop it, unless a newer one came.
      setTimeout(
        () => setLink((was) => (was?.url === url ? null : was)),
        ttlS * 1000,
      );
      if (tab) {
        // Opened blank on the click (so no popup blocker stops it), then
        // pointed at deco.chat without a way back to this page.
        tab.opener = null;
        tab.location.href = url;
      }
    },
    onError: (error: Error, tab) => {
      tab?.close();
      toast.error(error.message);
    },
  });
  const disconnect = useMutation({
    mutationFn: () =>
      studio.call("CHANNELS_ACTION_CALL", {
        connection_id: connection.id,
        tool: "disconnect_reader",
        arguments: { confirm: true },
      }),
    onSuccess: async () => {
      setLink(null);
      toast.success(t("channels.chat.readerDisconnected"));
      await refresh();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <div className="flex flex-col gap-3 rounded-xl border px-4 py-3">
      <div>
        <h4 className="text-sm font-medium text-foreground">
          {t("channels.chat.readerTitle")}
        </h4>
        <p className="text-sm text-muted-foreground">
          {t("channels.chat.readerDescription")}
        </p>
      </div>
      {setup.reader_connected ? (
        <p className="flex items-center gap-2 text-sm text-foreground">
          <Dot on />
          <span className="min-w-0">
            {byName && at
              ? t("channels.chat.readerConnectedBy", {
                  name: byName,
                  time: formatRelativeTime(new Date(at), language),
                })
              : byName
                ? t("channels.chat.readerConnectedByName", { name: byName })
                : at
                  ? t("channels.chat.readerConnectedAt", {
                      time: formatRelativeTime(new Date(at), language),
                    })
                  : t("channels.chat.readerOn")}
          </span>
        </p>
      ) : (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Dot on={false} />
          {t("channels.chat.readerNone")}
        </p>
      )}
      {showLink && link && (
        <p className="text-xs text-muted-foreground">
          {t("channels.chat.readerLinkHint")}{" "}
          <a
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-foreground underline underline-offset-2"
          >
            {t("channels.chat.readerOpenLink")}
          </a>
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={setup.reader_connected ? "outline" : "brand"}
          disabled={connect.isPending}
          onClick={() => connect.mutate(window.open("about:blank", "_blank"))}
        >
          <LinkExternal01 size={14} />
          {setup.reader_connected
            ? t("channels.chat.reconnectReader")
            : t("channels.chat.connectReader")}
        </Button>
        {setup.reader_connected && (
          <Button
            size="sm"
            variant="outline"
            disabled={disconnect.isPending}
            onClick={() => setConfirming(true)}
          >
            {t("channels.chat.disconnectReader")}
          </Button>
        )}
      </div>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("channels.chat.disconnectTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("channels.chat.disconnectDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("channels.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => disconnect.mutate()}
            >
              {t("channels.chat.disconnectReader")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function ReplySettings({
  connection,
  setup,
}: {
  connection: Connection;
  setup: ChatSetup;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const saved = replyFieldsOf(setup);
  const [fields, setFields] = useState<ReplyFields>(saved);
  const input = saveSettingsInput(fields);
  const changed =
    JSON.stringify(input) !== JSON.stringify(saveSettingsInput(saved));
  const set = <K extends keyof ReplyFields>(key: K, value: ReplyFields[K]) =>
    setFields((was) => ({ ...was, [key]: value }));
  const id = (name: string) => `chat-${name}-${connection.id}`;

  const save = useMutation({
    mutationFn: (args: NonNullable<ReturnType<typeof saveSettingsInput>>) =>
      studio.call("CHANNELS_ACTION_CALL", {
        connection_id: connection.id,
        tool: "save_settings",
        arguments: args,
      }),
    onSuccess: async () => {
      toast.success(t("channels.chat.settingsSaved"));
      await queryClient.invalidateQueries({
        queryKey: KEYS.channelsChatSetup(org.id, connection.id),
      });
    },
  });

  return (
    <form
      className="flex flex-col gap-4 rounded-xl border px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (input) save.mutate(input);
      }}
    >
      <div>
        <h4 className="text-sm font-medium text-foreground">
          {t("channels.chat.repliesTitle")}
        </h4>
        <p className="text-sm text-muted-foreground">
          {t("channels.chat.repliesDescription")}
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <Label htmlFor={id("welcome-on")}>
              {t("channels.chat.welcomeTitle")}
            </Label>
            <p className="text-sm text-muted-foreground">
              {t("channels.chat.welcomeDescription")}
            </p>
          </div>
          <Switch
            id={id("welcome-on")}
            checked={fields.welcomeOn}
            onCheckedChange={(on) => set("welcomeOn", on)}
          />
        </div>
        {fields.welcomeOn && (
          <Textarea
            id={id("welcome")}
            aria-label={t("channels.chat.welcomeTitle")}
            maxLength={MAX_WELCOME}
            rows={3}
            placeholder={t("channels.chat.welcomePlaceholder")}
            value={fields.welcome}
            onChange={(e) => set("welcome", e.target.value)}
          />
        )}
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <Label htmlFor={id("allowlist-on")}>
              {t("channels.chat.allowlistTitle")}
            </Label>
            <p className="text-sm text-muted-foreground">
              {t("channels.chat.allowlistDescription")}
            </p>
          </div>
          <Switch
            id={id("allowlist-on")}
            checked={fields.allowlistOn}
            onCheckedChange={(on) => set("allowlistOn", on)}
          />
        </div>
        {fields.allowlistOn && (
          <>
            <Input
              id={id("domains")}
              aria-label={t("channels.chat.allowlistTitle")}
              autoComplete="off"
              spellCheck={false}
              placeholder="example.com, example.org"
              value={fields.domains}
              onChange={(e) => set("domains", e.target.value)}
            />
            <div className="flex flex-col gap-1.5">
              <Label id={id("allowlist-mode")}>
                {t("channels.chat.allowlistModeLabel")}
              </Label>
              <RadioGroup
                aria-labelledby={id("allowlist-mode")}
                value={fields.allowlistMode}
                onValueChange={(value) => {
                  const mode = ALLOWLIST_MODES.find((m) => m === value);
                  if (mode) set("allowlistMode", mode);
                }}
                className="gap-2"
              >
                {ALLOWLIST_MODES.map((mode) => (
                  <label
                    key={mode}
                    className="flex cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2.5 hover:bg-accent has-[[data-state=checked]]:border-primary"
                  >
                    <RadioGroupItem
                      value={mode}
                      className="mt-0.5"
                      aria-label={
                        mode === "room"
                          ? t("channels.chat.allowlistModeRoom")
                          : t("channels.chat.allowlistModeAuthor")
                      }
                    />
                    <div className="min-w-0">
                      <span className="block text-sm font-medium">
                        {mode === "room"
                          ? t("channels.chat.allowlistModeRoom")
                          : t("channels.chat.allowlistModeAuthor")}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {mode === "room"
                          ? t("channels.chat.allowlistModeRoomDescription")
                          : t("channels.chat.allowlistModeAuthorDescription")}
                      </span>
                    </div>
                  </label>
                ))}
              </RadioGroup>
            </div>
            <p className="text-xs text-muted-foreground">
              {fields.allowlistMode === "room"
                ? !setup.reader_connected &&
                  domainsOf(fields.domains).length > MAX_BOT_CHECK_DOMAINS
                  ? t("channels.chat.allowlistRoomNoReader")
                  : t("channels.chat.allowlistRoomHint")
                : setup.reader_connected
                  ? t("channels.chat.allowlistHint")
                  : t("channels.chat.allowlistNoReader")}
            </p>
          </>
        )}
      </div>
      {save.isError && (
        <p role="alert" className="text-sm text-destructive">
          {save.error.message}
        </p>
      )}
      <div>
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={!input || !changed || save.isPending}
        >
          {save.isPending
            ? t("channels.chat.saving")
            : t("channels.chat.saveSettings")}
        </Button>
      </div>
    </form>
  );
}
