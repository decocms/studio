/**
 * The Overview's first card: how the day is going in one sentence, three
 * starter questions, and a box for yours. Questions go to the chat beside the
 * page, where the conversation continues.
 */

import { type FormEvent, useRef, useState } from "react";
import {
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
import { shrinkBack, takeOver } from "./card-takeover";
import { AnalysisLink, DexCard } from "./dex-card";
import { WarmAnalysis } from "./full-analysis";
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
  const card = useRef<HTMLElement>(null);
  const [aimed, setAimed] = useState(false);
  const [opening, setOpening] = useState(false);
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
  const attach = (el: HTMLElement | null) => {
    card.current = el;
    if (el) shrinkBack(el);
    return followScroll(el);
  };
  // The card grows over the page first, its lime closing on the way; a tab
  // picked meanwhile wins. Either way this card is gone, so it stays closed.
  const openAnalysis = async (open: () => void) => {
    if (opening) return;
    setOpening(true);
    if (!card.current || (await takeOver(card.current))) open();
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
    <DexCard
      ref={attach}
      framed={atTop && !opening}
      line={line}
      link={
        onAnalysis && (
          <AnalysisLink
            onClick={() => void openAnalysis(onAnalysis)}
            onAim={() => setAimed(true)}
          />
        )
      }
    >
      {aimed && <WarmAnalysis />}
      {canAsk && (
        <div data-dex-ask className="relative">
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
                !ready && "bg-muted text-muted-foreground disabled:opacity-100",
              )}
            >
              <ArrowUp size={20} />
            </Button>
          </form>
        </div>
      )}
      {canAsk && (
        <ul data-dex-ask className="-ml-1 flex flex-wrap gap-1">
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
    </DexCard>
  );
}
