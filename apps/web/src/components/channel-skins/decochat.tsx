/**
 * deco.chat: a room as deco.chat's web app draws it (github.com/decocms/chat,
 * web/features/chat/Message.svelte, room-sidebar/ThreadCards.svelte). Flat
 * rows on a warm white: a 40px face, the text 16px to its right; the name
 * in semibold with the time ("17:42") small beside it; the same author's
 * next lines within 5 minutes under it, the time in the face's column on
 * hover. A reply starts its own group, with the line it answers one row
 * above: a spine from the face curls up to a small face, "@author" and the
 * start of that line. A coding agent's line has its provider's tile (Claude's
 * orange ✻, Codex's black ◎…) and its name in that colour. A thread is a
 * card under the line that started it: its title, "3 replies · Last reply
 * 17:42" and an arrow. The day is a small label between two rules.
 */
import { ArrowRight } from "@untitledui/icons";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useT } from "@/i18n/use-t.ts";
import { useSkinFormat } from "./format.ts";
import { Avatar, Body, layout, Media, Reactions, Skinned } from "./parts.tsx";
import type { ChatMessage, SkinProps } from "./types.ts";

/** deco.chat keeps a run going for 5 minutes (features/chat/model.ts `continues`). */
const RUN = 5 * 60_000;

type Provider =
  | "claude"
  | "codex"
  | "gemini"
  | "cursor"
  | "copilot"
  | "opencode";

/**
 * Which coding agent, from its name ("claude-3", "codex-1"), as deco.chat
 * picks it from a model when the kind isn't stamped; Claude when unknown.
 */
export function agentProvider(name: string | null | undefined): Provider {
  const value = name ?? "";
  return /codex|gpt|openai|\bo[1-9]\b/i.test(value)
    ? "codex"
    : /gemini|antigravity|^agy/i.test(value)
      ? "gemini"
      : /cursor/i.test(value)
        ? "cursor"
        : /copilot/i.test(value)
          ? "copilot"
          : /opencode/i.test(value)
            ? "opencode"
            : "claude";
}

const MARKS: Record<Provider, string> = {
  claude: "✻",
  codex: "◎",
  gemini: "✦",
  cursor: "▲",
  copilot: "◉",
  opencode: "▣",
};

/** deco.chat's clock beside a name: 24 hours, "22:05". */
const hhmm = (locale: string, iso: string) =>
  new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));

/**
 * A quoted line as deco.chat cuts it: one line of plain text, its markdown
 * marks left out and its lines joined with " - ".
 */
export const plainQuote = (text: string | null | undefined) =>
  (text ?? "")
    .replace(/```[^`]*```/g, " ")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/^[ \t]*(?:#{1,6}|>|[-*•]|\d+[.)])[ \t]+/gm, "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" - ");

/** A face: a person's (Studio's avatar), or an agent's tinted tile with its glyph. */
function Face({
  author,
  className,
}: {
  author: ChatMessage["author"];
  className?: string;
}) {
  if (author?.agent) {
    const provider = agentProvider(author.name);
    return (
      <span
        aria-hidden
        data-agent={provider}
        className={cn("grid shrink-0 place-items-center", className)}
      >
        <span className="sk-ch-tile grid size-full place-items-center rounded-[25%] leading-none">
          {MARKS[provider]}
        </span>
      </span>
    );
  }
  return (
    <Avatar
      name={author?.name ?? null}
      src={author?.photo ?? null}
      className={className}
    />
  );
}

export function DecoChat({
  messages,
  renderText,
  onOpen,
  onThread,
  header,
  actions,
  highlight,
}: SkinProps) {
  const t = useT();
  const f = useSkinFormat();
  return (
    <Skinned skin="chat" className="px-2 pt-1 pb-6">
      {header}
      {layout(messages, RUN, f.longDay).map((it, i, all) => {
        if (it.type === "day")
          return (
            <div
              key={it.key}
              role="separator"
              className={cn(
                "sk-muted flex items-center gap-3 px-3 text-xs font-medium before:h-px before:flex-1 before:bg-[var(--sk-line)] after:h-px after:flex-1 after:bg-[var(--sk-line)]",
                i === 0 ? "mt-2 mb-1" : "mt-5 mb-1",
              )}
            >
              {it.label}
            </div>
          );
        const { m } = it;
        if (m.stub)
          return (
            <div key={it.key} data-message-id={m.id} className="pr-3 pl-[68px]">
              <ThreadCard m={m} onThread={onThread} />
            </div>
          );
        if (m.system && !m.author)
          return (
            <p key={it.key} className="sk-muted my-2 px-3 text-center text-xs">
              {m.system}
            </p>
          );
        // A reply always starts its own group, as in deco.chat.
        const first = it.first || !!m.reply;
        const prev = all[i - 1];
        const afterDay = prev?.type === "day";
        const agent = m.author?.agent
          ? agentProvider(m.author.name)
          : undefined;
        return (
          <article
            key={it.key}
            data-message-id={m.id}
            data-agent={agent}
            className={cn(
              "group/m relative rounded-lg pr-3 pl-3 transition-colors duration-150 hover:bg-[var(--sk-hover)]",
              first ? (afterDay ? "mt-2 pt-1" : "mt-5 pt-1") : "pt-0",
              highlight === m.id ? "bg-[var(--sk-hover)]" : null,
            )}
          >
            {actions?.(m) ? (
              <div className="absolute -top-3 right-3 z-10 rounded-lg border bg-[var(--sk-bg)] opacity-0 transition-opacity duration-150 group-hover/m:opacity-100 focus-within:opacity-100">
                {actions(m)}
              </div>
            ) : null}
            {m.reply ? (
              <div
                data-agent={
                  m.reply.agent ? agentProvider(m.reply.author) : undefined
                }
                className="sk-muted relative mb-1 flex h-[22px] min-w-0 items-center gap-1 pl-14 text-[14px] leading-[18px]"
              >
                <span
                  aria-hidden
                  className="sk-ch-spine pointer-events-none absolute top-1/2 -bottom-1 left-[19px] w-[29px]"
                />
                <Face
                  author={{
                    name: m.reply.author,
                    ...(m.reply.agent ? { agent: true } : {}),
                  }}
                  className="size-4 text-[9px]"
                />
                <span
                  className={cn(
                    "shrink-0 font-medium",
                    m.reply.agent ? "sk-ch-agent-name" : "sk-quote-who",
                  )}
                >
                  @{m.reply.author ?? t("channelSkins.someone")}
                </span>
                <span className="min-w-0 truncate">
                  {plainQuote(m.reply.text)}
                </span>
              </div>
            ) : null}
            <div className="flex items-start gap-4">
              <div className="w-10 shrink-0">
                {first ? (
                  <Face author={m.author} className="size-10 text-lg" />
                ) : (
                  <span className="sk-muted -mx-3 block text-center text-xs leading-6 whitespace-nowrap opacity-0 group-hover/m:opacity-100 group-focus-within/m:opacity-100">
                    {m.ts ? hhmm(f.locale, m.ts) : ""}
                  </span>
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                {first ? (
                  <div className="sk-muted -mb-0.5 flex min-h-5 flex-wrap items-center gap-x-2 text-xs">
                    <span
                      className={cn(
                        "text-[14px] leading-5 font-semibold",
                        agent ? "sk-ch-agent-name" : null,
                      )}
                      style={agent ? undefined : { color: "var(--sk-head)" }}
                    >
                      {m.author?.name ?? "?"}
                    </span>
                    {m.author?.bot ? (
                      <span className="sk-ch-bot">BOT</span>
                    ) : null}
                    {m.author?.tag ? <span>{m.author.tag}</span> : null}
                    {m.ts ? (
                      <time dateTime={m.ts}>{hhmm(f.locale, m.ts)}</time>
                    ) : null}
                  </div>
                ) : null}
                {m.system ? (
                  <div className="sk-muted">{m.system}</div>
                ) : (
                  <div>
                    <Body m={m} renderText={renderText} />
                    {m.edited && !m.deleted ? (
                      <span className="sk-muted ml-1 text-xs select-none">
                        {t("channelSkins.editedParen")}
                      </span>
                    ) : null}
                  </div>
                )}
                {m.media?.map((x, j) => (
                  <Media
                    // biome-ignore lint/suspicious/noArrayIndexKey: media has no id
                    key={j}
                    media={x}
                    onOpen={onOpen}
                    className="mt-1 rounded-lg"
                  />
                ))}
                <Reactions
                  m={m}
                  counts
                  chip="flex h-6 items-center gap-1 rounded-full border border-[var(--sk-line)] bg-[var(--sk-chip)] px-2 text-xs"
                />
                {m.thread ? <ThreadCard m={m} onThread={onThread} /> : null}
              </div>
            </div>
          </article>
        );
      })}
    </Skinned>
  );
}

/**
 * A thread as deco.chat shows it in the room: a card under the line that
 * started it, with who replied last, the thread's title, how many replies
 * and when the last one was, and an arrow. The source names no title: the
 * card says "Thread".
 */
function ThreadCard({
  m,
  onThread,
}: {
  m: ChatMessage;
  onThread?: SkinProps["onThread"];
}) {
  const t = useT();
  const f = useSkinFormat();
  const thread = m.thread;
  if (!thread) return null;
  // deco.chat shows the person whose thread it is; the closest here is the
  // latest person who replied, else the latest agent.
  const face =
    thread.people?.find((p) => !p.agent) ?? thread.people?.[0] ?? null;
  const count = thread.count
    ? thread.count === 1
      ? t("channelSkins.repliesOne")
      : t("channelSkins.replies", { count: thread.count })
    : null;
  const last = thread.lastTs
    ? t("channelSkins.lastReply", { time: f.chatStamp(thread.lastTs) })
    : null;
  return (
    <button
      type="button"
      onClick={() => onThread?.(m)}
      disabled={!onThread}
      className="sk-ch-card focus-ring mt-2 flex w-full items-center gap-3 rounded-xl bg-[var(--sk-in)] p-3 text-left transition-colors enabled:hover:bg-[var(--sk-hover)]"
    >
      {face ? <Face author={face} className="size-8 text-sm" /> : null}
      <span className="min-w-0 flex-1">
        <strong className="block truncate leading-5 font-medium">
          {thread.title ?? t("channelSkins.thread")}
        </strong>
        <small className="sk-muted block truncate text-xs leading-4">
          {[count, last].filter(Boolean).join(" · ")}
        </small>
      </span>
      <ArrowRight aria-hidden size={16} className="sk-muted shrink-0" />
    </button>
  );
}
