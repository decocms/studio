/**
 * The connection policy (`policy.ts`) applied to stored messages before they
 * are offered: in the `channelEvent` workflow's own `policy` step, and on
 * every other way a stored message reaches the offer (the hub forwarder's
 * copy, the in-request ingest, the sweep of messages never offered). A
 * message the policy refuses is marked offered (`markOffered`): no later
 * batch, copy or sweep offers it. One whose people aren't known yet is left
 * unoffered for a while, and judged again.
 *
 * The policy decides which messages start a run, not what an agent can read:
 * a refused message is still stored, and in the conversation's history.
 */
import { mapBounded } from "@decocms/shared/std";
import type {
  ChannelCredentialStorage,
  NativeCredential,
} from "@/storage/channel-credentials";
import type {
  ChannelParticipant,
  ChannelsStorage,
  InsertedMessage,
} from "@/storage/channels";
import { isDirect, isOwnAccount } from "./conversation-display";
import { webhookScope } from "./native/webhook";
import {
  allowedBy,
  type ChannelPolicy,
  isPersonEmail,
  judgeMessage,
  normalizePhone,
  phoneKey,
  type PolicyIdentity,
  type PolicyIdentitySource,
  type PolicyVerdict,
  personAllowed,
  restricts,
  storedPolicy,
} from "./policy";
import type { ChannelProvider, PolicyContext, PolicyOutcome } from "./provider";
import { isOwnAuthor } from "./virtual";
import { whatsappPhone } from "./whatsapp-phone";

export interface PolicyGateDeps {
  channels: Pick<
    ChannelsStorage,
    | "connectionPolicy"
    | "holdsConversation"
    | "conversationKinds"
    | "conversationParticipants"
    | "personRows"
    | "phoneChatAuthors"
    | "conversationsWithOtherMessages"
    | "markOffered"
  >;
  /** Connections' credentials, for a native provider's own policy and
   *  lookups (deco.chat); a worker's source never reads them. */
  credentials?: Pick<ChannelCredentialStorage, "get" | "set" | "delete">;
}

/** The credentials a native provider needs; throws when they aren't wired. */
function credentialsOf(deps: Pick<PolicyGateDeps, "credentials">) {
  if (!deps.credentials) {
    throw new Error("Channel credentials are not wired for the policy");
  }
  return deps.credentials;
}

interface LoadedPolicy {
  organizationId: string;
  source: string;
  externalId: string;
  name: string | null;
  policy: ChannelPolicy | null;
  provider: ChannelProvider | undefined;
  credential: NativeCredential | null;
}

/** A native source's provider; imported here, as the workflow does: the
 *  providers import much of the app. */
async function nativeProvider(
  source: string,
): Promise<ChannelProvider | undefined> {
  const { nativeProviderOf } = await import("./native");
  return nativeProviderOf(source);
}

/**
 * A connection's policy: the one stored on it, else what its provider kept
 * before (`legacyPolicy`). Null when there is no such connection. Throws on
 * a stored policy that doesn't parse: its messages wait unoffered rather
 * than go out under no policy.
 */
async function loadPolicy(
  deps: Pick<PolicyGateDeps, "channels" | "credentials">,
  connectionId: string,
): Promise<LoadedPolicy | null> {
  const row = await deps.channels.connectionPolicy(connectionId);
  if (!row) return null;
  const provider = await nativeProvider(row.source);
  const credential =
    provider?.legacyPolicy || provider?.policyIdentity
      ? await credentialsOf(deps).get(row.organizationId, connectionId)
      : null;
  return {
    organizationId: row.organizationId,
    source: row.source,
    externalId: row.externalId,
    name: row.name,
    policy:
      storedPolicy(row.policy) ?? provider?.legacyPolicy?.(credential) ?? null,
    provider,
    credential,
  };
}

/**
 * A connection's policy as it applies now (`CHANNELS_CONNECTION_POLICY_GET`,
 * deco.chat's `save_settings`): null when none was ever set.
 */
export async function effectivePolicy(
  deps: Pick<PolicyGateDeps, "channels" | "credentials">,
  connectionId: string,
): Promise<ChannelPolicy | null> {
  return (await loadPolicy(deps, connectionId))?.policy ?? null;
}

/**
 * Whether one person may be answered on a connection: not blocked, and on
 * its allowlist when it has one, whatever the allowlist's scope (a DM's room
 * is that person). With a block list, someone with no usable phone or email
 * may not. For a step that acts on one author before any offer,
 * such as provisioning a founder's organization on a first DM. A
 * connection with no policy, or none at all, allows everyone.
 */
export async function personAllowedOn(
  deps: Pick<PolicyGateDeps, "channels" | "credentials">,
  connectionId: string,
  person: { phone?: string | null; email?: string | null },
): Promise<boolean> {
  const loaded = await loadPolicy(deps, connectionId);
  return personAllowed(loaded?.policy ?? null, {
    emails: person.email ? [person.email] : [],
    phones: person.phone ? [normalizePhone(person.phone)] : [],
  });
}

/** Sources whose ids can carry a phone: an author's id, or the id of the
 *  1:1 conversation with them. */
const PHONE_IDS: Record<string, (id: string | null) => string | null> = {
  whatsapp: whatsappPhone,
};

/** An account whose own lines are not a person of the room. */
type OwnAccount = Pick<LoadedPolicy, "externalId" | "name">;

/**
 * Who people are from what Studio stored of them, read after the batch is
 * stored, so a person sent beside the message counts: the author's own
 * person row (`channels.people`: email, phone). On WhatsApp author ids are
 * the worker's own and name no phone, but a 1:1 conversation's id is the
 * other person's phone: it names an author with no phone stored.
 *
 * A room's people are the authors among its newest messages
 * (`conversationParticipants`): someone who never wrote there is not seen.
 * The connections' own accounts are not of them: by id, by name, by phone
 * where the account's id is one, or on WhatsApp by having written in the
 * 1:1 conversations of two or more other people (`phoneChatAuthors`), which
 * only the number itself can. The message's own author must match too, which
 * also keeps out someone who took the account's name.
 */
export function storedIdentity(
  channels: Pick<
    ChannelsStorage,
    "conversationParticipants" | "personRows" | "phoneChatAuthors"
  >,
  stored: {
    organizationId: string;
    /** The connection holding the messages. */
    connectionId: string;
    source: string;
    accounts: OwnAccount[];
  },
): PolicyIdentitySource {
  const { organizationId, connectionId, source, accounts } = stored;
  const phoneOfId = PHONE_IDS[source];
  const once = <T>(read: (id: string) => Promise<T>) => {
    const reads = new Map<string, Promise<T>>();
    return (id: string) => {
      const reading = reads.get(id) ?? read(id);
      reads.set(id, reading);
      return reading;
    };
  };
  const peopleIn = once(async (conversationId: string) => {
    const found = await channels.conversationParticipants(organizationId, [
      { connectionId, conversationId },
    ]);
    return found.get(`${connectionId}\u0000${conversationId}`) ?? [];
  });
  const personRow = once(async (id: string) =>
    (await channels.personRows(organizationId, connectionId, [id])).get(id),
  );
  /** Authors of 1:1 conversations with two or more other people. */
  let numbers: Promise<Set<string>> | undefined;
  const ownNumbers = () => {
    numbers ??= channels
      .phoneChatAuthors(organizationId, connectionId)
      .then((authors) => {
        const chats = new Map<string, Set<string>>();
        for (const a of authors) {
          const chat = phoneOfId?.(a.conversationId);
          if (!chat || phoneKey(chat) === phoneKey(a.phone)) continue;
          chats.set(
            a.authorId,
            (chats.get(a.authorId) ?? new Set()).add(a.conversationId),
          );
        }
        return new Set(
          [...chats].flatMap(([id, others]) => (others.size > 1 ? [id] : [])),
        );
      });
    return numbers;
  };
  const ownPhones = new Set(
    accounts.flatMap((a) => {
      const phone = phoneOfId?.(a.externalId);
      return phone ? [phoneKey(phone)] : [];
    }),
  );
  const isOwn = (person: ChannelParticipant) =>
    accounts.some(
      (a) =>
        isOwnAuthor(source, a.externalId, person.id) || isOwnAccount(a, person),
    ) ||
    (!!person.phone && ownPhones.has(phoneKey(person.phone)));
  const identityOf = (
    person: { id: string | null; email?: string | null; phone?: string | null },
    chatPhone: string | null = null,
  ): PolicyIdentity | null => {
    const emails =
      person.email && isPersonEmail(person.email) ? [person.email] : [];
    const phone = person.phone || phoneOfId?.(person.id) || chatPhone;
    const phones = phone ? [normalizePhone(phone)].filter(Boolean) : [];
    return emails.length > 0 || phones.length > 0 ? { emails, phones } : null;
  };
  const authorOf = async (message: InsertedMessage) => {
    const chatPhone = phoneOfId?.(message.conversationId) ?? null;
    if (!message.authorId) {
      // Addressed to the account in a 1:1: the other person wrote it.
      return message.addressedConnectionId || message.handedOver
        ? identityOf({ id: null }, chatPhone)
        : null;
    }
    return identityOf(
      { ...(await personRow(message.authorId)), id: message.authorId },
      chatPhone,
    );
  };
  return {
    author: authorOf,
    room: async (message, allow) => {
      const author = await authorOf(message);
      if (author && !allowedBy(allow, author)) return false;
      // A 1:1 conversation's one person is its author.
      if (author && phoneOfId?.(message.conversationId)) return true;
      let unknown = !author;
      for (const person of await peopleIn(message.conversationId)) {
        if (person.id === message.authorId || isOwn(person)) continue;
        const who = identityOf(person);
        if (who && allowedBy(allow, who)) continue;
        if (phoneOfId && (await ownNumbers()).has(person.id)) continue;
        if (who) return false;
        unknown = true;
      }
      return unknown ? null : true;
    },
  };
}

/**
 * How long a message whose people the channel can't name yet waits,
 * unoffered, to be judged again before it is refused for good: when the hub's
 * copy of it brings the person (a minute or two later), when a hand-over is
 * sent again, or by the sweep of messages never offered (each 5 minutes,
 * from 5 minutes on, while a trigger's `max_age_s` still takes it).
 */
export const IDENTITY_WAIT_MS = 15 * 60_000;

/** Messages of a batch judged at a time. */
const JUDGE_CONCURRENCY = 10;

const REFUSED_UNKNOWN: ReadonlySet<PolicyVerdict> = new Set([
  "unknown_author",
  "unchecked",
]);

/** What the policies decided of a batch, by index in its messages (so a
 *  workflow step records it as it is); the rest are refused. */
export interface GatedMessages<T = number> {
  allowed: T[];
  /** Not offered now, nor refused: judged again (`IDENTITY_WAIT_MS`). */
  waiting: T[];
}

/** One connection's policy, ready to judge messages. */
interface Judge {
  connectionId: string;
  loaded: LoadedPolicy;
  policy: ChannelPolicy;
  context: PolicyContext | null;
  who: PolicyIdentitySource;
  /** `who` is what Studio stored, which may still arrive. */
  stored: boolean;
}

function judgeFor(
  deps: PolicyGateDeps,
  connectionId: string,
  loaded: LoadedPolicy,
  policy: ChannelPolicy,
  storedWho: PolicyIdentitySource,
): Judge {
  const { provider } = loaded;
  const target = { organizationId: loaded.organizationId, connectionId };
  const context: PolicyContext | null =
    provider?.policyIdentity || provider?.policyApplied
      ? {
          ctx: webhookScope(
            { channels: deps.channels, credentials: credentialsOf(deps) },
            target,
          ),
          target,
          credential: loaded.credential,
        }
      : null;
  const native = (context && provider?.policyIdentity?.(context)) ?? null;
  return {
    connectionId,
    loaded,
    policy,
    context,
    who: native ?? storedWho,
    stored: !native,
  };
}

/**
 * A batch's stored messages judged by their connections' policies: the one
 * holding the conversation and, for a message addressed to another
 * connection's account, that one's too. The refused ones are marked offered.
 * One whose people the channel can't name yet waits (`IDENTITY_WAIT_MS`).
 * One by a connection's own account passes its policy as it is. One deleted
 * or withheld (`gone`, a hand-over's) is judged like any other: let through,
 * it could be answered "none took it", and the source's agent would answer.
 * Throws when a policy can't be read (the messages stay unoffered); a
 * provider's lookup that fails is the provider's to bound, and refuses the
 * message.
 */
export async function gateChannelMessages(
  deps: PolicyGateDeps,
  messages: InsertedMessage[],
): Promise<GatedMessages> {
  const byConnection = new Map<string, number[]>();
  messages.forEach((m, i) => {
    byConnection.set(m.connectionId, [
      ...(byConnection.get(m.connectionId) ?? []),
      i,
    ]);
  });
  const policies = new Map<string, LoadedPolicy | null>();
  for (const id of new Set(
    messages.flatMap((m) => [
      m.connectionId,
      ...(m.addressedConnectionId ? [m.addressedConnectionId] : []),
    ]),
  )) {
    policies.set(id, await loadPolicy(deps, id));
  }
  const allowed: number[] = [];
  const waiting: number[] = [];
  for (const [connectionId, indexes] of byConnection) {
    const loaded = policies.get(connectionId);
    if (!loaded) {
      allowed.push(...indexes);
      continue;
    }
    const addressedTo = new Set(
      indexes.flatMap((i) => messages[i]?.addressedConnectionId ?? []),
    );
    addressedTo.delete(connectionId);
    const others = [...addressedTo].flatMap((id) => {
      const other = policies.get(id);
      return other ? [{ id, loaded: other }] : [];
    });
    const storedWho = storedIdentity(deps.channels, {
      organizationId: loaded.organizationId,
      connectionId,
      source: loaded.source,
      accounts: [loaded, ...others.map((o) => o.loaded)],
    });
    const welcomes = !!(
      loaded.policy?.welcome_message && loaded.provider?.policyApplied
    );
    const holding =
      loaded.policy && (restricts(loaded.policy) || welcomes)
        ? judgeFor(deps, connectionId, loaded, loaded.policy, storedWho)
        : null;
    const addressed = new Map(
      others.flatMap(({ id, loaded: other }) =>
        other.policy && restricts(other.policy)
          ? [[id, judgeFor(deps, id, other, other.policy, storedWho)] as const]
          : [],
      ),
    );
    if (!holding && addressed.size === 0) {
      allowed.push(...indexes);
      continue;
    }
    // Read only for the messages `addressed_only` would otherwise refuse.
    const unaddressed = holding?.policy.addressed_only
      ? indexes.flatMap((i) => {
          const m = messages[i];
          return m && !m.addressedConnectionId ? [m.conversationId] : [];
        })
      : [];
    const kinds = await deps.channels.conversationKinds(
      loaded.organizationId,
      connectionId,
      unaddressed,
    );
    const verdictBy = async (
      judge: Judge | null | undefined,
      m: InsertedMessage,
    ): Promise<PolicyVerdict> =>
      !judge ||
      isOwnAuthor(judge.loaded.source, judge.loaded.externalId, m.authorId)
        ? "allowed"
        : judgeMessage(
            judge.policy,
            m,
            judge.who,
            isDirect(kinds.get(m.conversationId) ?? null),
          );
    const judged = await mapBounded(indexes, JUDGE_CONCURRENCY, async (i) => {
      const m = messages[i];
      if (!m) return null;
      const own = await verdictBy(holding, m);
      const other = addressed.get(m.addressedConnectionId ?? "");
      const by = own === "allowed" ? other : holding;
      const verdict = own === "allowed" ? await verdictBy(other, m) : own;
      return {
        i,
        message: m,
        /** The holding connection's verdict, for its provider. */
        own,
        verdict,
        by,
        waits:
          !!by?.stored &&
          REFUSED_UNKNOWN.has(verdict) &&
          Math.abs(Date.now() - new Date(m.ts).getTime()) < IDENTITY_WAIT_MS,
      };
    });
    const decided = judged.flatMap((j) => j ?? []);
    const refused: InsertedMessage[] = [];
    for (const { i, message, verdict, by, waits } of decided) {
      if (verdict === "allowed") {
        allowed.push(i);
        continue;
      }
      if (waits) waiting.push(i);
      else refused.push(message);
      console.warn(
        JSON.stringify({
          event: waits ? "channels_policy_waiting" : "channels_policy_refused",
          connection_id: by?.connectionId ?? connectionId,
          source: loaded.source,
          scope: by?.policy.allow?.scope ?? "room",
          reason: verdict,
        }),
      );
    }
    if (refused.length > 0) await deps.channels.markOffered(refused);
    const applied = loaded.provider?.policyApplied;
    if (holding?.context && applied) {
      const { policy, context } = holding;
      const heard = policy.welcome_message
        ? await deps.channels.conversationsWithOtherMessages(
            loaded.organizationId,
            connectionId,
            decided.map((d) => d.message),
          )
        : null;
      const outcomes: PolicyOutcome[] = decided.flatMap((d) =>
        d.waits
          ? []
          : [
              {
                message: d.message,
                verdict: d.own,
                first: !!heard && !heard.has(d.message.conversationId),
              },
            ],
      );
      await applied({ ...context, policy }, outcomes);
    }
  }
  const inOrder = (a: number, b: number) => a - b;
  return { allowed: allowed.sort(inOrder), waiting: waiting.sort(inOrder) };
}

/** `gateChannelMessages`, as the messages themselves. */
export async function gatedMessages(
  deps: PolicyGateDeps,
  messages: InsertedMessage[],
): Promise<GatedMessages<InsertedMessage>> {
  if (messages.length === 0) return { allowed: [], waiting: [] };
  const { allowed, waiting } = await gateChannelMessages(deps, messages);
  const at = (i: number) => messages[i] ?? [];
  return { allowed: allowed.flatMap(at), waiting: waiting.flatMap(at) };
}
