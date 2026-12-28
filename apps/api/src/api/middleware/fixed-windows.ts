const WINDOW_MS = 60_000;
const MAX_TRACKED = 20_000;

/**
 * Fixed one-minute windows, in memory, per replica. The function it returns
 * adds `amount` to what the key used in its window, and answers the ms until
 * that window ends when the key is over `max` (null when it isn't).
 */
export function createFixedWindows(now: () => number = Date.now) {
  const windows = new Map<string, { start: number; used: number }>();

  return (key: string, max: number, amount = 1): number | null => {
    const at = now();
    const w = windows.get(key);
    if (!w || at - w.start >= WINDOW_MS) {
      if (windows.size >= MAX_TRACKED) {
        for (const [k, v] of windows) {
          if (at - v.start >= WINDOW_MS) windows.delete(k);
        }
        if (windows.size >= MAX_TRACKED) windows.clear();
      }
      windows.set(key, { start: at, used: amount });
      return null;
    }
    w.used += amount;
    return w.used <= max ? null : w.start + WINDOW_MS - at;
  };
}
