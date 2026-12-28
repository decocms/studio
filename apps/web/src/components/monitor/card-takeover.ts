/**
 * Dex's card becoming the full analysis, and back. The card grows down to the
 * foot of the page as its lime closes, pushing what is under it off screen,
 * and only then does the page change; the analysis opens in a card of that
 * same size. Coming back, the card shrinks from it and the lime opens again. Nothing moves when motion is reduced.
 */

import { scrollParent } from "./scroll-parent";

const GROW_MS = 560;
const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
/** The analysis page's own bottom gutter and least height (`pb-6`, `min-h-112`). */
const GUTTER = 24;
const LEAST = 448;

/** The analysis card's height as it left, for the Overview's to shrink from. */
let left: number | null = null;

const still = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** What only the Overview's card holds: the question box and its starters. */
const askParts = (card: HTMLElement) =>
  card.querySelectorAll<HTMLElement>("[data-dex-ask]");

const below = (card: HTMLElement) => {
  const all = [...(card.parentElement?.children ?? [])];
  return all.slice(all.indexOf(card) + 1);
};

/** Grows the card over the page. False when it left the screen meanwhile. */
export async function takeOver(card: HTMLElement): Promise<boolean> {
  if (still()) return true;
  const panel = scrollParent(card);
  if (!panel) return true;
  const from = card.getBoundingClientRect();
  const top = from.top - panel.getBoundingClientRect().top + panel.scrollTop;
  const to = Math.max(panel.clientHeight - top - GUTTER, LEAST);
  panel.scrollTo({ top: 0, behavior: "smooth" });
  const fade: KeyframeAnimationOptions = {
    duration: GROW_MS * 0.5,
    easing: "ease-out",
    fill: "forwards",
  };
  for (const el of [...askParts(card), ...below(card)]) {
    el.animate([{ opacity: 1 }, { opacity: 0 }], fade);
  }
  const growth = card.animate(
    [{ height: `${from.height}px` }, { height: `${to}px` }],
    { duration: GROW_MS, easing: EASE, fill: "forwards" },
  );
  await growth.finished.catch(() => {});
  return card.isConnected;
}

/** Ref for the analysis card: leaves its height to the card that replaces it. */
export function leaveHeight(card: HTMLElement | null) {
  if (!card) return;
  return () => {
    left = card.offsetHeight;
    // Only for the page that opens in its place, not a later visit.
    setTimeout(() => {
      left = null;
    });
  };
}

/** Ref work for the Overview's card: shrinks back if the analysis just closed. */
export function shrinkBack(card: HTMLElement) {
  const from = left;
  left = null;
  if (from === null || still()) return;
  card.animate(
    [
      // The analysis' plain card; the end is the card's own lime.
      {
        height: `${from}px`,
        padding: "0px",
        borderRadius: "16px",
        backgroundColor: "transparent",
      },
      { height: `${card.offsetHeight}px` },
    ],
    { duration: GROW_MS, easing: EASE },
  );
  for (const el of [...askParts(card), ...below(card)]) {
    el.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: GROW_MS,
      easing: "ease-in",
    });
  }
}

/** Ref for the analysis itself: settles in once the card is in place. */
export function settleIn(el: HTMLElement | null) {
  if (!el || still()) return;
  const enter = el.animate(
    [
      { opacity: 0, transform: "translateY(16px)" },
      { opacity: 1, transform: "none" },
    ],
    { duration: 420, easing: "ease-out" },
  );
  return () => enter.cancel();
}
