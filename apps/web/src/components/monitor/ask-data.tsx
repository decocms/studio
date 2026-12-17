/**
 * The Overview's first card: how the day is going in one sentence, three
 * starter questions, and a box for yours. Questions go to the chat beside the
 * page, where the conversation continues.
 */

import { type FormEvent, useState } from "react";
import {
  ArrowRight,
  Activity,
  ArrowUp,
  BarChart01,
  Microphone01,
  SearchMd,
} from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useOptionalChatPrefs } from "@/components/chat/context";
import { TierTrigger } from "@/components/chat/tier-trigger";
import { useAskInChat } from "@/hooks/use-ask-in-chat";
import { usePanelActions } from "@/layouts/shell-layout";
import { useVoiceInput } from "@/hooks/use-voice-input.ts";
import { useT } from "@/i18n/use-t.ts";
import { flyTextToChat, flyToChat } from "./fly-to-chat";
import { scrollParent } from "./scroll-parent";
import type { Said } from "./sales-status";

/** Words said so far after what was typed, one space apart. */
function joined(...parts: string[]): string {
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join(" ");
}

let visit = 0;
let greetedVisit = -1;

/** Called once when the Monitor opens; switching its tabs keeps the visit. */
export function beginMonitorVisit(): number {
  visit += 1;
  return visit;
}

/** A cartoon pop from below the circle: overshoot, a little squash, settle. */
function riseIn(el: HTMLElement | null) {
  if (!el) return;
  greetedVisit = visit;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const pop = el.animate(
    [
      { transform: "translateY(105%) scale(0.9, 1.1)" },
      { transform: "translateY(-14%) scale(1.06, 0.94)", offset: 0.55 },
      { transform: "translateY(5%) scale(0.98, 1.02)", offset: 0.78 },
      { transform: "translateY(0) scale(1)" },
    ],
    {
      duration: 700,
      delay: 200,
      easing: "cubic-bezier(0.34, 1.2, 0.64, 1)",
      fill: "backwards",
    },
  );
  return () => pop.cancel();
}

/** Opens the org's full analysis, as a link in running text. */
export function AnalysisLink({
  onClick,
  className,
}: {
  onClick: () => void;
  className?: string;
}) {
  const t = useT();
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "group focus-ring inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium text-special underline decoration-current/40 underline-offset-4 transition-colors hover:decoration-current dark:text-brand-purple",
        className,
      )}
    >
      {t("monitor.analysis.open")}
      <ArrowRight
        size={16}
        className="shrink-0 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none"
      />
    </button>
  );
}

export function AskData({
  project,
  line,
  canAsk = true,
  onAnalysis,
}: {
  project: string | null;
  /** The day's sales in a sentence, still loading, or nothing to say. */
  line: Said[] | "loading" | null;
  /** Asking reads your own org's data; a customer's board only shows the line. */
  canAsk?: boolean;
  /** The org's full analysis, one step in; absent on one project or customer. */
  onAnalysis?: () => void;
}) {
  const t = useT();
  const ask = useAskInChat();
  const { openSidePanel } = usePanelActions();
  const prefs = useOptionalChatPrefs();
  const voice = useVoiceInput();
  const [text, setText] = useState("");
  // Dex pops up once per visit to the Monitor, not on every tab change.
  const [greet] = useState(() => greetedVisit !== visit);
  // Lime-framed only with the page at its top; scrolled, a plain card like the rest.
  const [atTop, setAtTop] = useState(true);
  const followScroll = (el: HTMLElement | null) => {
    if (!el) return;
    const panel = scrollParent(el);
    const read = () =>
      setAtTop((panel ? panel.scrollTop : window.scrollY) <= 0);
    read();
    const target = panel ?? window;
    target.addEventListener("scroll", read, { passive: true });
    return () => target.removeEventListener("scroll", read);
  };
  // What was typed when dictation started; the words said go after it.
  const [typed, setTyped] = useState("");
  const recording = voice.status === "recording";
  const shown = recording
    ? joined(typed, voice.transcript, voice.interimTranscript)
    : text;
  const ready = shown.trim().length > 0;

  const suggestions = [
    { icon: Activity, text: t("monitor.ask.suggestion.today") },
    { icon: BarChart01, text: t("monitor.ask.suggestion.pages") },
    { icon: SearchMd, text: t("monitor.ask.suggestion.errors") },
  ];

  const send = (question: string) => {
    const trimmed = question.trim();
    if (!trimmed) return;
    if (!ask(trimmed)) setText((current) => current || trimmed);
  };
  // A starter flies into the chat beside the page before it is asked there.
  const sendStarter = async (question: string, chip: HTMLElement) => {
    openSidePanel();
    await flyToChat(chip).catch(() => {});
    send(question);
  };
  const finishDictation = () => {
    const said = joined(typed, voice.stopRecording());
    setText(said);
    return said;
  };
  // A typed question flies over too, from the box it was written in.
  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const question = (recording ? finishDictation() : text).trim();
    if (!question) return;
    const field = e.currentTarget.querySelector("input") ?? e.currentTarget;
    setText("");
    openSidePanel();
    await flyTextToChat(question, field).catch(() => {});
    send(question);
  };
  const onMic = () => {
    if (recording) {
      finishDictation();
      return;
    }
    setTyped(text);
    void voice.startRecording();
  };

  // Nothing to say and nobody to ask: no card for Dex to sit in alone.
  if (!line && !canAsk && !onAnalysis) return null;

  return (
    // The Overview's highlight: a white card set in the brand's lime, like the
    // site's own sections, with Dex saying how the day is going.
    <section
      ref={followScroll}
      className={cn(
        "transition-[padding,background-color,border-radius] duration-300 ease-out motion-reduce:transition-none",
        atTop
          ? "rounded-3xl bg-brand p-2.5 sm:rounded-[32px] sm:p-8"
          : "rounded-2xl bg-transparent p-0",
      )}
    >
      <div
        className={cn(
          "flex flex-col gap-4 rounded-2xl bg-card p-3.5 transition-shadow sm:p-5 duration-300 motion-reduce:transition-none",
          !atTop && "shadow-edge",
        )}
      >
        <div className="flex items-end gap-2 sm:gap-3">
          <div className="relative size-10 shrink-0 overflow-hidden rounded-full bg-brand sm:size-16">
            <div ref={greet ? riseIn : undefined} className="absolute inset-0">
              {/* The original art, its lime background matching the circle. */}
              <img
                src="/dex.webp"
                alt=""
                aria-hidden
                draggable={false}
                className="size-full object-cover select-none"
              />
            </div>
          </div>
          <div className="min-w-0 flex-1">
            {line === "loading" ? (
              <span
                aria-hidden
                className="flex flex-col gap-1.5 rounded-2xl rounded-bl-md bg-muted px-4 py-3"
              >
                <span className="h-4 w-11/12 animate-pulse rounded-full bg-foreground/10" />
                <span className="h-4 w-2/3 animate-pulse rounded-full bg-foreground/10" />
              </span>
            ) : (
              (line || onAnalysis) && (
                <p className="w-fit max-w-full rounded-2xl rounded-bl-md bg-muted px-3.5 py-2.5 text-base leading-snug sm:px-4 sm:text-lg font-medium text-brand-foreground dark:text-foreground">
                  {line?.map((part, i) => (
                    <span
                      key={i}
                      className={cn(
                        part.tone && "tnum",
                        // The day's change is the line's point: marked like a highlighter.
                        part.tone === "up" &&
                          "rounded-md bg-brand px-1 text-brand-foreground box-decoration-clone",
                        part.tone === "down" &&
                          "rounded-md bg-destructive/15 px-1 text-destructive box-decoration-clone",
                      )}
                    >
                      {part.text}
                    </span>
                  ))}
                  {line && onAnalysis && " "}
                  {onAnalysis && <AnalysisLink onClick={onAnalysis} />}
                </p>
              )
            )}
          </div>
        </div>
        {canAsk && (
          <div className="relative">
            <form
              onSubmit={(e) => void onSubmit(e)}
              className="@container/chat-bottom focus-within-ring relative flex items-center gap-1.5 rounded-2xl bg-card p-1.5 pl-4 text-foreground shadow-edge dark:bg-muted"
            >
              <input
                value={shown}
                onChange={(e) => setText(e.target.value)}
                readOnly={recording}
                placeholder={
                  project
                    ? t("monitor.ask.placeholderProject", { project })
                    : t("monitor.ask.placeholder")
                }
                aria-label={t("monitor.ask.label")}
                className="h-8 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground/50"
              />
              {prefs && <TierTrigger />}
              {voice.isSupported && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-pressed={recording}
                  onClick={onMic}
                  title={
                    recording
                      ? t("monitor.ask.stopDictating")
                      : t("monitor.ask.dictate")
                  }
                  aria-label={
                    recording
                      ? t("monitor.ask.stopDictating")
                      : t("monitor.ask.dictate")
                  }
                  className={cn(
                    "text-muted-foreground hover:text-foreground",
                    recording &&
                      "bg-destructive/10 text-destructive hover:text-destructive",
                  )}
                >
                  <Microphone01 size={18} />
                </Button>
              )}
              <Button
                type="submit"
                size="icon"
                variant={ready ? "default" : "ghost"}
                disabled={!ready}
                aria-label={t("monitor.ask.send")}
                title={t("monitor.ask.send")}
                className={cn(
                  "size-8 shrink-0",
                  !ready &&
                    "bg-muted text-muted-foreground disabled:opacity-100",
                )}
              >
                <ArrowUp size={20} />
              </Button>
            </form>
          </div>
        )}
        {canAsk && (
          <ul className="-ml-1 flex flex-wrap gap-1">
            {suggestions.map(({ icon: Icon, text: question }) => (
              <li key={question}>
                <button
                  type="button"
                  onClick={(e) => void sendStarter(question, e.currentTarget)}
                  className="focus-ring flex cursor-pointer items-center gap-2 rounded-full px-3 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <Icon size={16} className="shrink-0" />
                  {question}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
