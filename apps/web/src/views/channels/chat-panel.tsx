/**
 * A deco.chat connection's setup. One connection is one bot, which Studio
 * puts in rooms itself: the person signs in to deco.chat (`sign_in` gives the
 * address, and deco.chat sends them back to this page), picks one of their
 * rooms (`list_rooms`), and `add_to_room` puts the bot there. Studio reads
 * the rooms with the login of the first who did it, until
 * `disconnect_reader`. Two reply settings (`save_settings`), both off until
 * set: a welcome line for a room the bot joins, and the email domains the bot
 * answers, checked on everyone in the room or on each line's author.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { AlertCircle, ChevronRight, LinkExternal01 } from "@untitledui/icons";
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
import { Alert, AlertDescription } from "@decocms/ui/components/alert.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import { ListRow } from "@decocms/ui/components/list-row.tsx";
import {
  RadioGroup,
  RadioGroupItem,
} from "@decocms/ui/components/radio-group.tsx";
import { SearchInput } from "@decocms/ui/components/search-input.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { toast } from "@decocms/ui/components/sonner.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { Switch } from "@decocms/ui/components/switch.tsx";
import { Textarea } from "@decocms/ui/components/textarea.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import type { OrgMemberRow } from "@/components/sections-editor/conflict-author";
import { useMembersQuery } from "@/hooks/use-members.ts";
import { useT } from "@/i18n/use-t.ts";
import { channelConnectionLabel } from "@/lib/channel-accounts";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import type { Connection } from "./connection-dialogs.tsx";

/** A deco.chat room, by its name there. */
interface Room {
  id: string;
  title: string | null;
}

/** What `setup_status` answers. */
interface ChatSetup {
  bot_saved: boolean;
  /** Where the bot is. */
  rooms?: Room[];
  /** The Studio user who connected it, when it is known. */
  connected_by?: string | null;
  /** Whether this person signed in to deco.chat and can pick a room. */
  signed_in?: boolean;
  /** Whether Studio has a login to read the rooms with, and whose. */
  reader_connected: boolean;
  reader_connected_by?: string | null;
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

/** Runs one of the connection's actions. */
function useChatAction(connectionId: string) {
  const studio = useStudioTools();
  return async <T,>(tool: string, args: Record<string, unknown> = {}) => {
    const { result } = await studio.call("CHANNELS_ACTION_CALL", {
      connection_id: connectionId,
      tool,
      arguments: args,
    });
    return result as T;
  };
}

function useChatSetup(connectionId: string) {
  const { org } = useProjectContext();
  const run = useChatAction(connectionId);
  return useQuery({
    queryKey: KEYS.channelsChatSetup(org.id, connectionId),
    queryFn: () => run<ChatSetup>("setup_status"),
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
          {setup.data.bot_saved && (
            <Connected connection={connection} setup={setup.data} />
          )}
          <Connect connection={connection} setup={setup.data} />
          {setup.data.bot_saved && (
            <ReplySettings connection={connection} setup={setup.data} />
          )}
        </>
      )}
    </section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 px-4 py-2.5">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right text-foreground">{children}</dd>
    </div>
  );
}

/** Where the bot is, who connected it and whose login Studio reads it with. */
function Connected({
  connection,
  setup,
}: {
  connection: Connection;
  setup: ChatSetup;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const run = useChatAction(connection.id);
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const members: readonly OrgMemberRow[] =
    useMembersQuery().data?.data?.members ?? [];
  const nameOf = (userId: string | null | undefined) =>
    members.find((m) => userId && m.userId === userId)?.user?.name;
  const rooms = setup.rooms ?? [];
  const by = nameOf(setup.connected_by);
  const login = nameOf(setup.reader_connected_by);

  const disconnect = useMutation({
    mutationFn: () => run("disconnect_reader", { confirm: true }),
    onSuccess: async () => {
      toast.success(t("channels.chat.disconnected"));
      await queryClient.invalidateQueries({
        queryKey: KEYS.channelsChatSetup(org.id, connection.id),
      });
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <div className="rounded-xl border text-sm">
      <dl className="divide-y">
        <Fact label={t("channels.chat.rooms")}>
          {rooms.length === 0 ? (
            t("channels.chat.noRooms")
          ) : (
            <ul className="flex flex-col gap-1">
              {rooms.map((room) => (
                <li key={room.id} className="truncate">
                  {room.title || t("channels.chat.unnamedRoom")}
                </li>
              ))}
            </ul>
          )}
        </Fact>
        {by && <Fact label={t("channels.chat.connectedBy")}>{by}</Fact>}
        {setup.reader_connected && (
          <Fact label={t("channels.chat.readWith")}>
            {login
              ? t("channels.chat.loginOf", { name: login })
              : t("channels.chat.someLogin")}{" "}
            <button
              type="button"
              className="focus-ring rounded text-muted-foreground underline underline-offset-2 hover:text-foreground"
              disabled={disconnect.isPending}
              onClick={() => setConfirming(true)}
            >
              {t("channels.chat.disconnect")}
            </button>
          </Fact>
        )}
      </dl>
      {!setup.reader_connected && (
        <p className="border-t px-4 py-2.5 text-muted-foreground">
          {t("channels.chat.noLogin")}
        </p>
      )}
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
              {t("channels.chat.disconnect")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * The way to one more room: a sign-in to deco.chat in this tab, which comes
 * back here, and then the list of the person's rooms.
 */
function Connect({
  connection,
  setup,
}: {
  connection: Connection;
  setup: ChatSetup;
}) {
  const t = useT();
  const { org } = useProjectContext();
  const run = useChatAction(connection.id);
  const queryClient = useQueryClient();
  const { sign_in: ended } = useSearch({ strict: false }) as {
    sign_in?: "refused" | "failed";
  };
  const first = !setup.rooms?.length;

  const signIn = useMutation({
    mutationFn: () => run<{ authorize_url: string }>("sign_in"),
    onSuccess: ({ authorize_url }) => {
      window.location.href = authorize_url;
    },
  });
  const rooms = useQuery({
    queryKey: KEYS.channelsChatRooms(org.id, connection.id),
    queryFn: async () => (await run<{ rooms: Room[] }>("list_rooms")).rooms,
    enabled: !!setup.signed_in,
  });
  const add = useMutation({
    mutationFn: (room: string) =>
      run<{ room: Room; bot_name: string }>("add_to_room", { room }),
    onSuccess: ({ room, bot_name }) => {
      toast.success(
        t("channels.chat.added", {
          bot: bot_name,
          room: room.title || t("channels.chat.unnamedRoom"),
        }),
      );
    },
    // Either way: the sign-in ends with the pick, or may have ended before it.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: KEYS.channels(org.id) }),
  });
  const error =
    add.error?.message ??
    signIn.error?.message ??
    (setup.signed_in
      ? rooms.error?.message
      : ended === "refused"
        ? t("channels.chat.signInRefused")
        : ended && t("channels.chat.signInFailed"));

  return (
    <>
      {error && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {/* The sign-in is in use, not listed, while the bot is being added. */}
      {(setup.signed_in || add.isPending) && !rooms.isError ? (
        rooms.isPending ? (
          <Skeleton className="h-40 w-full" />
        ) : (
          <RoomPicker
            bot={channelConnectionLabel(connection)}
            rooms={rooms.data}
            here={setup.rooms ?? []}
            adding={add.isPending ? add.variables : null}
            onPick={(room) => add.mutate(room.id)}
            onCheckAgain={() => void rooms.refetch()}
          />
        )
      ) : (
        <div
          className={cn(
            "flex flex-col items-start gap-3",
            first && "rounded-xl border px-4 py-3",
          )}
        >
          {!setup.reader_connected && (
            <p className="text-sm text-muted-foreground">
              {t("channels.chat.signInDescription")}
            </p>
          )}
          <Button
            size="sm"
            variant={first ? "brand" : "outline"}
            disabled={signIn.isPending}
            onClick={() => signIn.mutate()}
          >
            <LinkExternal01 size={14} />
            {first ? t("channels.chat.signIn") : t("channels.chat.addRoom")}
          </Button>
        </div>
      )}
    </>
  );
}

/** For searching: lowercase, without accents. */
const plain = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The person's rooms; a click on one puts the bot there. */
function RoomPicker({
  bot,
  rooms,
  here,
  adding,
  onPick,
  onCheckAgain,
}: {
  /** The channel's name, which is the bot's. */
  bot: string;
  rooms: Room[];
  /** The ones the bot is already in. */
  here: Room[];
  /** The id of the one it is being put in. */
  adding: string | null;
  onPick: (room: Room) => void;
  onCheckAgain: () => void;
}) {
  const t = useT();
  const [search, setSearch] = useState("");

  if (rooms.length === 0) {
    return (
      <div className="flex flex-col items-start gap-3 rounded-xl border px-4 py-3">
        <p className="text-sm text-muted-foreground">
          {t("channels.chat.noRoomToPick")}
        </p>
        <Button size="sm" variant="outline" onClick={onCheckAgain}>
          {t("channels.chat.checkAgain")}
        </Button>
      </div>
    );
  }
  const shown = rooms
    .map((room) => ({
      ...room,
      name: room.title || t("channels.chat.unnamedRoom"),
    }))
    .filter(({ name }) => plain(name).includes(plain(search.trim())));
  return (
    <div className="flex flex-col rounded-xl border">
      <div className="flex flex-col gap-2 border-b p-3">
        <h4 className="px-1 text-sm font-medium text-foreground">
          {t("channels.chat.pickTitle", { name: bot })}
        </h4>
        <SearchInput
          value={search}
          onChange={setSearch}
          placeholder={t("channels.chat.searchRooms")}
        />
      </div>
      {shown.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">
          {t("channels.chat.noRoomMatches", { query: search.trim() })}
        </p>
      ) : (
        <ul className="max-h-80 overflow-y-auto p-1.5">
          {shown.map((room) => (
            <li key={room.id}>
              <ListRow
                asChild
                title={room.name}
                meta={
                  here.some((r) => r.id === room.id)
                    ? t("channels.chat.alreadyHere")
                    : undefined
                }
                trailing={
                  adding === room.id ? (
                    <Spinner className="size-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight
                      size={16}
                      className="shrink-0 text-muted-foreground"
                    />
                  )
                }
              >
                <button
                  type="button"
                  disabled={adding !== null}
                  onClick={() => onPick(room)}
                />
              </ListRow>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t px-4 py-2.5 text-xs text-muted-foreground">
        {t("channels.chat.pickHint")}
      </p>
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
  const run = useChatAction(connection.id);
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
      run("save_settings", args),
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
                  ? t("channels.chat.allowlistRoomNoLogin")
                  : t("channels.chat.allowlistRoomHint")
                : setup.reader_connected
                  ? t("channels.chat.allowlistHint")
                  : t("channels.chat.allowlistNoLogin")}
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
