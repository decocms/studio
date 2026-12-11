/**
 * Jira: an issue's activity. The issue reads as a card (its key linking to
 * Jira, the summary, a status lozenge coloured by its category, the
 * assignee, type and priority, then the description); comments and
 * attachments as entries with the author's face, name and time; a field
 * change as one quiet line. No day dividers or runs: Jira stamps every
 * entry. Colours from Atlassian's design tokens: skill `channel-skins`.
 */
import { cn } from "@decocms/ui/lib/utils.ts";
import { useT } from "@/i18n/use-t.ts";
import { useSkinFormat } from "./format.ts";
import {
  Avatar,
  Body,
  Media,
  Skinned,
  ThreadLine,
  ThreadStub,
} from "./parts.tsx";
import type { ChatIssue, ChatMessage, SkinProps } from "./types.ts";

export function Jira({
  messages,
  renderText,
  onOpen,
  onThread,
  header,
  actions,
  highlight,
}: SkinProps) {
  const f = useSkinFormat();
  return (
    <Skinned skin="jira" className="flex flex-col gap-3 px-4 pt-3 pb-5">
      {header}
      {messages.map((m) => {
        if (m.stub)
          return (
            <ThreadStub
              key={m.id}
              m={m}
              onThread={onThread}
              className="text-[13px]"
            />
          );
        if (m.change || (m.system && !m.author))
          return <Change key={m.id} m={m} stamp={f.chatStamp} />;
        return (
          <div
            key={m.id}
            data-message-id={m.id}
            className={cn(
              "group/m relative rounded-md transition-colors duration-700",
              highlight === m.id && "bg-[var(--sk-hover)]",
            )}
          >
            {actions?.(m) ? (
              <div className="absolute -top-3 right-2 z-10 rounded-lg border bg-[var(--sk-bg)] opacity-0 transition-opacity duration-150 group-hover/m:opacity-100 focus-within:opacity-100">
                {actions(m)}
              </div>
            ) : null}
            {m.issue ? (
              <IssueCard
                m={m}
                issue={m.issue}
                renderText={renderText}
                onThread={onThread}
              />
            ) : (
              <Entry m={m} renderText={renderText} onOpen={onOpen} />
            )}
          </div>
        );
      })}
    </Skinned>
  );
}

function IssueCard({
  m,
  issue,
  renderText,
  onThread,
}: {
  m: ChatMessage;
  issue: ChatIssue;
  renderText?: SkinProps["renderText"];
  onThread?: SkinProps["onThread"];
}) {
  const f = useSkinFormat();
  const meta = [issue.type, issue.priority].filter(Boolean).join(" · ");
  return (
    <article className="sk-jr-card flex flex-col gap-2 p-3">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
        {issue.url ? (
          <a
            href={issue.url}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold hover:underline"
          >
            {issue.key}
          </a>
        ) : (
          <span className="font-semibold">{issue.key}</span>
        )}
        {meta ? <span className="sk-muted truncate">{meta}</span> : null}
        <span className="sk-muted ml-auto shrink-0">
          {m.ts ? f.chatStamp(m.ts) : ""}
        </span>
      </div>
      <h4
        className="text-[15px] leading-snug font-semibold"
        style={{ color: "var(--sk-head)" }}
      >
        {issue.summary}
      </h4>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px]">
        {issue.status ? (
          <span className="sk-jr-status" data-stage={issue.stage ?? undefined}>
            {issue.status}
          </span>
        ) : null}
        {issue.assignee ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <Avatar
              name={issue.assignee.name}
              src={issue.assignee.photo ?? null}
              className="size-5 text-[9px]"
            />
            <span className="truncate">{issue.assignee.name}</span>
          </span>
        ) : null}
      </div>
      {m.text || m.withheld ? (
        <div className="border-t border-[var(--sk-line)] pt-2">
          <Body m={m} renderText={renderText} />
        </div>
      ) : null}
      <ThreadLine m={m} onThread={onThread} className="text-[13px]" />
    </article>
  );
}

/** A comment or an attachment: who, when, and what. */
function Entry({
  m,
  renderText,
  onOpen,
}: {
  m: ChatMessage;
  renderText?: SkinProps["renderText"];
  onOpen?: SkinProps["onOpen"];
}) {
  const t = useT();
  const f = useSkinFormat();
  return (
    <div className="flex gap-2.5">
      <Avatar
        name={m.author?.name ?? null}
        src={m.author?.photo ?? null}
        className="mt-0.5 size-8"
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span
            className="truncate font-semibold"
            style={{ color: "var(--sk-head)" }}
          >
            {m.author?.name ?? "?"}
          </span>
          <span className="sk-muted shrink-0 text-xs">
            {m.ts ? f.chatStamp(m.ts) : ""}
          </span>
          {m.edited && !m.deleted ? (
            <span className="sk-muted text-xs">{t("channelSkins.edited")}</span>
          ) : null}
        </div>
        <Body m={m} renderText={renderText} />
        {m.media?.map((x, i) => (
          <Media
            // biome-ignore lint/suspicious/noArrayIndexKey: media has no id
            key={i}
            media={x}
            onOpen={onOpen}
            className="mt-1 rounded-md"
          />
        ))}
      </div>
    </div>
  );
}

/** A field change, or a notice: one muted line. */
function Change({
  m,
  stamp,
}: {
  m: ChatMessage;
  stamp: (iso: string) => string;
}) {
  return (
    <div
      data-message-id={m.id}
      className="sk-muted flex min-w-0 items-start gap-1.5 pl-1 text-[13px]"
    >
      {m.author ? (
        <Avatar
          name={m.author.name}
          src={m.author.photo ?? null}
          className="mt-0.5 size-4 text-[8px]"
        />
      ) : null}
      <span className="min-w-0 flex-1 whitespace-pre-line">
        {m.author?.name ? (
          <span className="font-semibold">{m.author.name} </span>
        ) : null}
        {m.text ?? m.system}
      </span>
      {m.ts ? <span className="shrink-0 text-xs">{stamp(m.ts)}</span> : null}
    </div>
  );
}
