/** One announcement per connection in this window, however often it's asked. */
const ANNOUNCE_COOLDOWN_MS = 15_000;
const ANNOUNCED_MAX = 1_000;
const announcedAt = new Map<string, number>();

/** Whether the connection may be announced now; records it when so. */
export function takeAnnounceSlot(
  organizationId: string,
  connectionId: string,
  now = Date.now(),
): boolean {
  const key = `${organizationId}:${connectionId}`;
  const last = announcedAt.get(key);
  if (last !== undefined && now - last < ANNOUNCE_COOLDOWN_MS) return false;
  announcedAt.delete(key);
  // Insertion order is time order: drop from the oldest.
  for (const [k, at] of announcedAt) {
    if (announcedAt.size < ANNOUNCED_MAX && now - at < ANNOUNCE_COOLDOWN_MS) {
      break;
    }
    announcedAt.delete(k);
  }
  announcedAt.set(key, now);
  return true;
}
