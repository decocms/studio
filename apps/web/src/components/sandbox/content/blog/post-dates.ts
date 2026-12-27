/**
 * A post's two editorial dates, `date` (published) and `dateModified`
 * (updated), stored as a bare calendar day "YYYY-MM-DD" and shown as
 * DD/MM/YYYY. Neither carries a time: the site places the day in its own
 * time zone, and a UTC instant would show the day before west of Greenwich.
 *
 * `dateModified` changes only when a person edits it (or asks for today) —
 * never on save. The go-live instant of a scheduled post is
 * `scheduledDatetime`, a separate field these helpers don't touch.
 *
 * Older posts may hold ISO date-times written by earlier versions of this
 * editor: "2026-10-21T00:00:00.000Z" from the date field (midnight UTC for
 * the picked day) and "2026-12-16T20:04:25.984Z" from the save stamp.
 * {@link toPostDay} reads both back as the day the person meant.
 */

const BARE_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
/** What the old date field wrote for a picked day. */
const UTC_MIDNIGHT = /T00:00(?::00(?:\.0+)?)?Z$/;
const DISPLAY = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

const pad = (n: number) => String(n).padStart(2, "0");

function realDay(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2099 || month < 1 || month > 12 || day < 1) {
    return null;
  }
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** The local calendar day of `date`, "YYYY-MM-DD". */
export function localDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * The day a stored post date stands for, or `null` when it isn't one.
 * A bare day is itself; midnight UTC is the day it names; any other instant
 * is the local day it falls on (`timeZone` pins it, for tests and the site's
 * own zone); a date-time without an offset is its date part.
 */
export function toPostDay(value: unknown, timeZone?: string): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  const bare = BARE_DAY.exec(s);
  if (bare) return realDay(+bare[1]!, +bare[2]!, +bare[3]!);
  const m = DATE_TIME.exec(s);
  if (!m) return null;
  const day = realDay(+m[1]!, +m[2]!, +m[3]!);
  if (!day || !m[7] || UTC_MIDNIGHT.test(s)) return day;
  const time = Date.parse(s);
  if (Number.isNaN(time)) return null;
  if (!timeZone) return localDay(new Date(time));
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(time);
}

/** "2026-10-21" → "21/10/2026"; "" when it isn't a day. */
export function formatPostDay(value: unknown): string {
  const day = toPostDay(value);
  if (!day) return "";
  const [y, m, d] = day.split("-");
  return `${d}/${m}/${y}`;
}

/** "21/10/2026" → "2026-10-21"; `null` when it isn't a real day. */
export function parsePostDay(input: string): string | null {
  const m = DISPLAY.exec(input.trim());
  return m ? realDay(+m[3]!, +m[2]!, +m[1]!) : null;
}

/**
 * Masks typing into DD/MM/YYYY: keeps digits only and inserts the slashes,
 * so "21102026" reads "21/10/2026".
 */
export function maskPostDayInput(input: string): string {
  const digits = input.replace(/\D/g, "").slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
}

export type PostDateError = "modifiedBeforePublished";

/**
 * Why the post's dates can't be saved, or `null`. Only an update day before
 * the publication day is refused: the site would have to hide one of them.
 *
 * Checked only once a person changes one of the two dates against `saved`,
 * the post as stored. Posts saved before `dateModified` stopped being
 * stamped on every save can hold a stamp before their publication day (a
 * post planned ahead, or one whose `date` was the UTC day); refusing those
 * would block every edit of a post nobody touched the dates of.
 */
export function postDateError(
  payload: Record<string, unknown>,
  saved?: Record<string, unknown>,
): PostDateError | null {
  const published = toPostDay(payload.date);
  const modified = toPostDay(payload.dateModified);
  if (
    saved &&
    published === toPostDay(saved.date) &&
    modified === toPostDay(saved.dateModified)
  ) {
    return null;
  }
  if (published && modified && modified < published) {
    return "modifiedBeforePublished";
  }
  return null;
}

/**
 * The payload with `date` and `dateModified` stored as bare days. A value
 * that isn't a date is left as it is, for the person to see and fix.
 * Pure: returns the SAME object when nothing changes.
 */
export function normalizePostDates(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  let next = payload;
  for (const key of ["date", "dateModified"] as const) {
    const value = payload[key];
    const day = toPostDay(value);
    if (day && day !== value) next = { ...next, [key]: day };
  }
  return next;
}
