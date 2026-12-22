/**
 * A Jira connection's setup besides its boards (the ingest picker): a
 * board's backfill run again, and the webhook Jira calls when an issue
 * changes. Studio reads the site itself, so there is no worker to set up.
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronDown } from "@untitledui/icons";
import { useState } from "react";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@decocms/ui/components/collapsible.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@decocms/ui/components/select.tsx";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { toast } from "@decocms/ui/components/sonner.tsx";
import { CopySnippet } from "@/components/connect/copy-snippet.tsx";
import { useT } from "@/i18n/use-t.ts";
import { KEYS } from "@/lib/query-keys";
import { useStudioTools } from "@/lib/studio-tools";
import { useProjectContext } from "@/sdk";
import type { Connection } from "./connection-dialogs.tsx";
import { conversationTitle } from "./conversation-face.ts";

/** How far back a backfill may read, in days; the first one read 90. */
const DAYS = ["7", "30", "90", "365"] as const;

/** For someone with `channels:manage`; the caller checks. */
export function JiraPanel({ connection }: { connection: Connection }) {
  return (
    <>
      <Backfill connection={connection} />
      <Webhook connectionId={connection.id} />
    </>
  );
}

function Backfill({ connection }: { connection: Connection }) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const boards = useQuery({
    queryKey: KEYS.channelsJiraBoards(org.id, connection.id),
    queryFn: () =>
      studio.call("CHANNELS_CONVERSATION_LIST", {
        connection_id: connection.id,
        limit: 100,
      }),
  });
  const rows =
    boards.data?.conversations.filter((c) => c.id.startsWith("board:")) ?? [];

  return (
    <section className="flex flex-col gap-3">
      <div>
        <h3 className="text-sm font-medium text-foreground">
          {t("channels.jira.backfillTitle")}
        </h3>
        <p className="text-sm text-muted-foreground">
          {t("channels.jira.backfillDescription")}
        </p>
      </div>
      {boards.isPending ? (
        <Skeleton className="h-12 w-full" />
      ) : boards.isError ? (
        <p className="text-sm text-destructive">{boards.error.message}</p>
      ) : rows.length === 0 ? (
        <p className="rounded-xl border px-4 py-6 text-center text-sm text-muted-foreground">
          {t("channels.jira.noBoards")}
        </p>
      ) : (
        <ul className="divide-y rounded-xl border">
          {rows.map((c) => (
            <BoardRow
              key={c.id}
              connectionId={connection.id}
              conversationId={c.id}
              name={conversationTitle(c, c.id)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function BoardRow({
  connectionId,
  conversationId,
  name,
}: {
  connectionId: string;
  conversationId: string;
  name: string;
}) {
  const t = useT();
  const studio = useStudioTools();
  const [days, setDays] = useState<string>("90");
  const backfill = useMutation({
    mutationFn: () =>
      studio.call("CHANNELS_ACTION_CALL", {
        connection_id: connectionId,
        tool: "backfill_board",
        arguments: { conversation_id: conversationId, days: Number(days) },
      }),
    onSuccess: () =>
      toast.success(t("channels.jira.backfillStarted", { name, days })),
    onError: (error: Error) => toast.error(error.message),
  });
  return (
    <li className="flex flex-wrap items-center gap-2 px-3 py-2">
      <span className="min-w-0 flex-1 basis-40 truncate text-sm text-foreground">
        {name}
      </span>
      <Select value={days} onValueChange={setDays}>
        <SelectTrigger
          size="sm"
          className="w-36"
          aria-label={t("channels.jira.backfillDays")}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {DAYS.map((d) => (
            <SelectItem key={d} value={d}>
              {t("channels.jira.lastDays", { days: d })}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        size="sm"
        variant="outline"
        disabled={backfill.isPending}
        onClick={() => backfill.mutate()}
      >
        {t("channels.jira.backfill")}
      </Button>
    </li>
  );
}

/** The Jira webhook events ingestion reads. */
const EVENTS = [
  "channels.jira.webhook.eventsIssue",
  "channels.jira.webhook.eventsComment",
  "channels.jira.webhook.eventsAttachment",
] as const;

/** What `webhook_setup` answers. */
interface WebhookSetup {
  webhook_url: string;
  /** Null for anyone but an owner or admin. */
  signing_secret: string | null;
}

function Webhook({ connectionId }: { connectionId: string }) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const [open, setOpen] = useState(false);
  const webhook = useQuery({
    queryKey: KEYS.channelsJiraWebhook(org.id, connectionId),
    queryFn: async () => {
      const { result } = await studio.call("CHANNELS_ACTION_CALL", {
        connection_id: connectionId,
        tool: "webhook_setup",
        arguments: {},
      });
      return result as WebhookSetup;
    },
    enabled: open,
  });
  const secret = webhook.data?.signing_secret ?? null;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-xl border"
    >
      <CollapsibleTrigger className="focus-ring group flex w-full items-center gap-2 rounded-xl px-4 py-3 text-left">
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">
            {t("channels.jira.webhook.title")}
          </span>
          <span className="block text-sm text-muted-foreground">
            {t("channels.jira.webhook.description")}
          </span>
        </span>
        <ChevronDown
          size={16}
          className="shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-3 border-t px-4 py-3 text-sm">
          {webhook.isPending ? (
            <Skeleton className="h-16 w-full" />
          ) : webhook.isError ? (
            <p className="text-destructive">{webhook.error.message}</p>
          ) : (
            <div className="flex flex-col divide-y rounded-lg border">
              <CopySnippet
                label={t("channels.jira.webhook.url")}
                code={webhook.data.webhook_url}
              />
              {secret ? (
                <CopySnippet
                  label={t("channels.jira.webhook.secret")}
                  code={secret}
                />
              ) : null}
            </div>
          )}
          {webhook.isSuccess && !secret ? (
            <p className="text-xs text-muted-foreground">
              {t("channels.jira.webhook.secretAdmins")}
            </p>
          ) : null}
          <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-muted-foreground">
            <li>{t("channels.jira.webhook.step1")}</li>
            <li>{t("channels.jira.webhook.step2")}</li>
            <li>{t("channels.jira.webhook.step3")}</li>
            <li>
              {t("channels.jira.webhook.step4")}
              <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-5 text-foreground">
                {EVENTS.map((key) => (
                  <li key={key}>{t(key)}</li>
                ))}
              </ul>
            </li>
            <li>{t("channels.jira.webhook.step5")}</li>
          </ol>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
