/**
 * What a conversation's turn tells beside its messages: what the ones they
 * reply to say, and what the connected account said there since the chat
 * last ran. The chat has seen neither: a scheduled run, another automation
 * or a person writes from the same account, and in a group only what is
 * addressed to the account becomes a turn.
 */

import type {
  ChannelSegmentsStorage,
  ReadSource,
  SaidMessage,
  UndeliveredMessage,
} from "@/storage/channel-segments";
import { writtenByOwnAccount } from "./channel-message";

/** Messages looked at for the account's own, and how many of those a turn
 *  tells of. */
const LOOK = 50;
const TOLD = 5;
/** How far back they are looked for. */
const SPAN_MS = 24 * 60 * 60 * 1000;

export interface TurnSaid {
  /** What the turn's messages reply to, apart from one another. */
  quoted: (SaidMessage & { fromAccount: boolean })[];
  /** What the account said since the chat last ran, oldest first. */
  account: SaidMessage[];
}

/** A failure to read it is logged, and the turn goes without it. */
export async function turnSaid(
  segments: Pick<ChannelSegmentsStorage, "said" | "connectionAccounts">,
  at: { from: ReadSource; conversationId: string },
  messages: UndeliveredMessage[],
  /** When the chat last ran; null while it runs. */
  lastRan: Date | null,
): Promise<TurnSaid> {
  const { from, conversationId } = at;
  const own = new Set(messages.map((m) => m.id));
  const ids = [
    ...new Set(
      messages.flatMap((m) =>
        m.replyTo && !own.has(m.replyTo) ? m.replyTo : [],
      ),
    ),
  ];
  const last = messages.at(-1);
  try {
    const quoted =
      ids.length > 0 ? await segments.said(from, conversationId, { ids }) : [];
    const recent =
      last && lastRan
        ? await segments.said(from, conversationId, {
            after: new Date(
              Math.max(lastRan.getTime(), last.ts.getTime() - SPAN_MS),
            ),
            until: last.ts,
            threadId: last.threadId,
            limit: LOOK,
          })
        : [];
    if (quoted.length === 0 && recent.length === 0) {
      return { quoted: [], account: [] };
    }
    const account = (
      await segments.connectionAccounts(from.organizationId, [
        from.connectionId,
      ])
    ).get(from.connectionId);
    // By its id alone: anyone can take its name, and the agent reads these as
    // its own words. In a direct chat its sends can come without an author.
    const byId = account && { ...account, name: null };
    const fromAccount = (m: SaidMessage) =>
      (m.direct && !m.authorId && !m.authorName) ||
      writtenByOwnAccount(byId, m);
    return {
      quoted: quoted.map((m) => ({ ...m, fromAccount: fromAccount(m) })),
      account: recent
        .filter((m) => fromAccount(m) && !ids.includes(m.id))
        .slice(-TOLD),
    };
  } catch (err) {
    console.error(
      `[automations] what was said before the messages of connection ${from.connectionId} was not read; the turn goes without it`,
      err,
    );
    return { quoted: [], account: [] };
  }
}
