/**
 * Dex's card: the brand's lime around a card, with Dex saying how the day is
 * going. The Overview asks from it and the full analysis opens inside it, so
 * the two look like one card.
 */

import { type ReactNode, type Ref, type UIEvent, useState } from "react";
import { cn } from "@decocms/ui/lib/utils.ts";
import { ArrowLeft, ArrowRight } from "@untitledui/icons";
import { useT } from "@/i18n/use-t.ts";
import type { Said } from "./sales-status";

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

const LINK =
  "group focus-ring inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium text-special underline decoration-current/40 underline-offset-4 transition-colors hover:decoration-current dark:text-brand-purple";

/** Opens the org's full analysis, as a link in running text. */
export function AnalysisLink({
  onClick,
  onAim,
  className,
}: {
  onClick: () => void;
  /** The pointer or focus reached it: a click is likely next. */
  onAim?: () => void;
  className?: string;
}) {
  const t = useT();
  return (
    <button
      type="button"
      onClick={onClick}
      onPointerEnter={onAim}
      onFocus={onAim}
      className={cn(LINK, className)}
    >
      {t("monitor.analysis.open")}
      <ArrowRight
        size={16}
        className="shrink-0 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none"
      />
    </button>
  );
}

/** Back to the Overview, where the link in was. */
export function OverviewLink({ onClick }: { onClick: () => void }) {
  const t = useT();
  return (
    <button type="button" onClick={onClick} className={LINK}>
      <ArrowLeft
        size={16}
        className="shrink-0 transition-transform group-hover:-translate-x-0.5 motion-reduce:transition-none"
      />
      {/* Sits on the sentence's baseline, as the link in did, icon first or not. */}
      <span className="self-baseline">{t("monitor.analysis.back")}</span>
    </button>
  );
}

/** More than the lime takes from the card's height (`sm:p-8`, twice). */
const FRAME_ROOM = 96;

export function DexCard({
  ref,
  line,
  link,
  framed: wanted = true,
  fill = false,
  children,
}: {
  ref?: Ref<HTMLElement>;
  /** The day's sales in a sentence, still loading, or nothing to say. */
  line: Said[] | "loading" | null;
  /** Ends what Dex says. */
  link?: ReactNode;
  /** Set in lime, or a plain card like the rest. */
  framed?: boolean;
  /** Takes the height it is given and scrolls inside. */
  fill?: boolean;
  children?: ReactNode;
}) {
  // Dex pops up once per visit to the Monitor, not on every tab change.
  const [greet] = useState(() => greetedVisit !== visit);
  // Reading further in, the card takes the frame's room too.
  const [reading, setReading] = useState(false);
  const framed = wanted && !reading;
  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    if (scrollTop <= 0) setReading(false);
    // With barely anything to scroll, the room gained would end the scroll
    // and bring the frame straight back.
    else if (scrollHeight - clientHeight > FRAME_ROOM) setReading(true);
  };
  return (
    <section
      ref={ref}
      className={cn(
        "flex flex-col transition-[padding,background-color,border-radius] duration-300 ease-out motion-reduce:transition-none",
        framed
          ? "rounded-3xl bg-brand p-2.5 sm:rounded-[32px] sm:p-8"
          : "rounded-2xl bg-transparent p-0",
        fill && "min-h-112 flex-1",
      )}
    >
      <div
        onScroll={fill ? onScroll : undefined}
        className={cn(
          "flex flex-1 flex-col gap-4 rounded-2xl bg-card p-3.5 transition-shadow sm:p-5 duration-300 motion-reduce:transition-none",
          !framed && "shadow-edge",
          fill && "min-h-0 overflow-y-auto overscroll-contain",
        )}
      >
        <div className="flex shrink-0 items-end gap-2 sm:gap-3">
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
              (line || link) && (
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
                  {line && link && " "}
                  {link}
                </p>
              )
            )}
          </div>
        </div>
        {children}
      </div>
    </section>
  );
}
