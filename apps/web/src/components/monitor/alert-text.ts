/**
 * Reads an alert's English title and body back into their parts (where, how
 * many, against how many, when), so the tab can say it in the viewer's
 * language and set the numbers apart. The server writes them from fixed
 * templates (`order-alerts.ts`, `traffic-alerts.ts`, `worker-memory-alerts.ts`);
 * an alert that matches none is shown as written.
 */

export interface AlertFacts {
  /** The store's or site's name as the alert named it. */
  place: string;
  observed: number;
  /** What `observed` is judged against: the expected count, or for a memory
   *  alert the requests the site served in the window. */
  expected: number;
  /** `HH:MM`, the start of the judged window. */
  from: string;
  /** `HH:MM`, its end; null when the body didn't say. */
  to: string | null;
}

const NUM = "([\\d,.]+)";
const TIME = "(\\d{2}:\\d{2})";
const num = (s: string) => Number(s.replace(/,/g, ""));

const TITLES: {
  re: RegExp;
  read: (m: RegExpMatchArray) => Partial<AlertFacts>;
}[] = [
  {
    // Orders at X are 90 % below expected since 14:00
    re: new RegExp(`^Orders at (.+) are \\d+ % below expected since ${TIME}$`),
    read: (m) => ({ place: m[1], from: m[2] }),
  },
  {
    // Card payments at X are failing: 3 of 40 customers got through since 14:00
    re: new RegExp(
      `^Card payments at (.+) are failing: ${NUM} of ${NUM} customers got through since ${TIME}$`,
    ),
    read: (m) => ({
      place: m[1],
      observed: num(m[2]!),
      expected: num(m[3]!),
      from: m[4],
    }),
  },
  {
    // Failed checkouts at X: 21 in an hour vs 7 expected, since 14:30
    re: new RegExp(
      `^(?:Payment denials|Cancellations|Failed checkouts) at (.+): ${NUM} in an hour vs ${NUM} expected, since ${TIME}$`,
    ),
    read: (m) => ({
      place: m[1],
      observed: num(m[2]!),
      expected: num(m[3]!),
      from: m[4],
    }),
  },
  {
    // Pageviews on site are 75 % below expected since 03:00
    re: new RegExp(
      `^(?:Visitors|Pageviews) on (.+) are \\d+ % below expected since ${TIME}$`,
    ),
    read: (m) => ({ place: m[1], from: m[2] }),
  },
  {
    // 1,234 critical memory overflows on site since 09:00
    re: new RegExp(
      `^${NUM} (?:critical )?memory overflows on (.+) since ${TIME}$`,
    ),
    read: (m) => ({ place: m[2], observed: num(m[1]!), from: m[3] }),
  },
];

const BODIES: RegExp[] = [
  // Orders: 4 between 14:00 and 15:00 vs 40 expected.
  new RegExp(
    `^[A-Za-z ]+: ${NUM} between ${TIME} and ${TIME} vs ${NUM} expected\\.$`,
  ),
];
// Card payments: 3 of 40 customers who paid by card between 14:00 and 15:00 had an order not declined.
// 72 memory overflows between 23:00 and 00:00, over 12,345 requests.
const MEMORY_BODY = new RegExp(
  `^${NUM} memory overflows between ${TIME} and ${TIME}, over ${NUM} requests\\.$`,
);
const CARD_BODY = new RegExp(
  `^Card payments: ${NUM} of ${NUM} customers who paid by card between ${TIME} and ${TIME} had`,
);

export function readAlert(title: string, body: string): AlertFacts | null {
  let facts: Partial<AlertFacts> | null = null;
  for (const t of TITLES) {
    const m = title.match(t.re);
    if (m) {
      facts = t.read(m);
      break;
    }
  }
  if (!facts?.place || !facts.from) return null;
  const card = body.match(CARD_BODY);
  const memory = body.match(MEMORY_BODY);
  if (memory) {
    facts.observed = num(memory[1]!);
    facts.from = memory[2];
    facts.to = memory[3];
    facts.expected = num(memory[4]!);
  } else if (card) {
    facts.observed = num(card[1]!);
    facts.expected = num(card[2]!);
    facts.from = card[3];
    facts.to = card[4];
  } else {
    for (const re of BODIES) {
      const m = body.match(re);
      if (m) {
        facts.observed = num(m[1]!);
        facts.from = m[2];
        facts.to = m[3];
        facts.expected = num(m[4]!);
        break;
      }
    }
  }
  if (
    facts.observed === undefined ||
    facts.expected === undefined ||
    !facts.from
  )
    return null;
  return {
    place: facts.place,
    observed: facts.observed,
    expected: facts.expected,
    from: facts.from,
    to: facts.to ?? null,
  };
}

/** How far below expected, as a whole percent; 100 when nothing was expected. */
export function belowPct(f: AlertFacts): number {
  return f.expected > 0
    ? Math.max(0, Math.round((1 - f.observed / f.expected) * 100))
    : 100;
}
