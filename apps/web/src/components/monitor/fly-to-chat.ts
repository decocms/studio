/**
 * Sends a copy of a clicked element flying into the chat's composer beside
 * the page, so a one-click question visibly lands where it will be answered;
 * the composer then glows for a moment to draw the eye there. Resolves when
 * it lands, at once when motion is reduced or there is no chat.
 */
export async function flyToChat(from: HTMLElement): Promise<void> {
  const ghost = from.cloneNode(true) as HTMLElement;
  await fly(ghost, from.getBoundingClientRect());
}

/**
 * The same flight for a typed question: the words leave the ask box as a
 * pill, from where the text sat, so sending looks like handing it over.
 */
export async function flyTextToChat(
  text: string,
  from: HTMLElement,
): Promise<void> {
  const box = from.getBoundingClientRect();
  const pill = document.createElement("span");
  pill.textContent = text;
  pill.className =
    "inline-flex h-8 items-center truncate rounded-full bg-background px-3 text-sm text-foreground shadow-edge dark:bg-muted";
  Object.assign(pill.style, {
    position: "fixed",
    left: `${box.left}px`,
    top: `${box.top + box.height / 2 - 16}px`,
    maxWidth: `${box.width}px`,
    visibility: "hidden",
  });
  document.body.appendChild(pill);
  const start = pill.getBoundingClientRect();
  pill.remove();
  pill.style.visibility = "";
  await fly(pill, start);
}

async function fly(ghost: HTMLElement, start: DOMRect): Promise<void> {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  // The panel opens on this click; let it lay out before aiming at it.
  await new Promise((r) =>
    requestAnimationFrame(() => requestAnimationFrame(r)),
  );
  // The rightmost composer on screen is the chat beside the page.
  const input = [...document.querySelectorAll<HTMLElement>("[data-chat-input]")]
    .filter((el) => el.getBoundingClientRect().width > 0)
    .sort(
      (a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left,
    )[0];
  if (!input) return;
  const target = input.getBoundingClientRect();
  Object.assign(ghost.style, {
    position: "fixed",
    left: `${start.left}px`,
    top: `${start.top}px`,
    width: `${start.width}px`,
    height: `${start.height}px`,
    margin: "0",
    zIndex: "60",
    pointerEvents: "none",
  });
  ghost.setAttribute("aria-hidden", "true");
  document.body.appendChild(ghost);
  const dx = target.left + 24 - start.left;
  const dy = target.top + target.height / 2 - (start.top + start.height / 2);
  const flight = ghost.animate(
    [
      { transform: "translate(0, 0) scale(1)", opacity: 1 },
      {
        transform: `translate(${dx * 0.55}px, ${dy * 0.35 - 40}px) scale(1.04)`,
        opacity: 1,
        offset: 0.5,
      },
      // Fully visible until it touches the box, then it sinks in.
      {
        transform: `translate(${dx * 0.97}px, ${dy * 0.97}px) scale(0.9)`,
        opacity: 1,
        offset: 0.92,
      },
      { transform: `translate(${dx}px, ${dy}px) scale(0.85)`, opacity: 0 },
    ],
    { duration: FLIGHT_MS, easing: "cubic-bezier(0.4, 0, 0.2, 1)" },
  );
  // Scheduled on the same clock as the flight, so the ring peaks on landing.
  glow(input.closest("form") ?? input.parentElement ?? input);
  try {
    await flight.finished;
  } finally {
    ghost.remove();
  }
}

const FLIGHT_MS = 600;
const RISE_MS = 60;
const FADE_MS = 520;

/** A quick lime ring around the composer that fades back to its usual edge. */
function glow(box: HTMLElement) {
  const rest = getComputedStyle(box).boxShadow;
  const base = rest === "none" ? "" : `${rest}, `;
  box.animate(
    [
      { boxShadow: `${base}0 0 0 0 transparent`, easing: "ease-out" },
      {
        boxShadow: `${base}0 0 0 4px color-mix(in oklab, var(--brand) 70%, transparent)`,
        offset: RISE_MS / (RISE_MS + FADE_MS),
        easing: "ease-out",
      },
      { boxShadow: `${base}0 0 0 0 transparent` },
    ],
    {
      delay: FLIGHT_MS - RISE_MS,
      duration: RISE_MS + FADE_MS,
      easing: "linear",
    },
  );
}
