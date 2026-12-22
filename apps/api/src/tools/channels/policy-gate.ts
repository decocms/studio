/**
 * The connection policy (`policy.ts`) applied to stored messages before they
 * are offered: in the `channelEvent` workflow's own `policy` step, and on
 * every other way a stored message reaches the offer (the hub forwarder's
 * copy, the in-request ingest, the sweep of messages never offered). A
 * message the policy refuses is marked offered (`markOffered`): no later
 * batch, copy or sweep offers it.
 */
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
    | "personRow"
    | "ownNumberAuthors"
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

/** Sources whose ids can carry a phone: an author's, or a 1:1 conversation's. */
const PHONE_IDS: Record<string, (id: string) => string | null> = {
  whatsapp: whatsappPhone,
};

/**
 * Who people are from what Studio stored of them: the person row the
 * source sent (`channels.people`: email, phone). WhatsApp author ids are the
 * worker's own and rarely name a phone; a 1:1 conversation's id names the
 * other person's, for an author with none stored. A conversation's people
 * are the authors among its newest messages (`conversationParticipants`):
 * someone who never wrote there is not seen. The connection's own account,
 * by its id, its name or (WhatsApp) `ownNumberAuthors`, is not one of them;
 * since anyone can take that name, the message's own author must match too,
 * which also refuses a message with no author.
 */
export function storedIdentity(
  channels: Pick<
    ChannelsStorage,
    "conversationParticipants" | "personRow" | "ownNumberAuthors"
  >,
  connection: {
    organizationId: string;
    id: string;
    source: string;
    externalId: string;
    name: string | null;
  },
): PolicyIdentitySource {
  const read = new Map<string, Promise<ChannelParticipant[]>>();
  const peopleIn = (conversationId: string) => {
    let people = read.get(conversationId);
    if (!people) {
      people = channels
        .conversationParticipants(connection.organizationId, [
          { connectionId: connection.id, conversationId },
        ])
        .then(
          (found) => found.get(`${connection.id}\u0000${conversationId}`) ?? [],
        );
      read.set(conversationId, people);
    }
    return people;
  };
  let own: Promise<Set<string>> | undefined;
  const phoneOfId = PHONE_IDS[connection.source];
  const identityOf = (person: {
    id: string;
    email: string | null;
    phone: string | null;
  }): PolicyIdentity | null => {
    const emails =
      person.email && isPersonEmail(person.email) ? [person.email] : [];
    const phones = [
      ...new Set(
        [person.phone, phoneOfId?.(person.id)]
          .filter((p): p is string => !!p)
          .map(normalizePhone)
          .filter(Boolean),
      ),
    ];
    return emails.length > 0 || phones.length > 0 ? { emails, phones } : null;
  };
  const authorOf = async (message: InsertedMessage) => {
    if (!message.authorId) return null;
    const person = await channels.personRow(
      connection.organizationId,
      connection.id,
      message.authorId,
    );
    return identityOf({
      id: message.authorId,
      email: person?.email ?? null,
      phone: person?.phone ?? phoneOfId?.(message.conversationId) ?? null,
    });
  };
  return {
    author: authorOf,
    room: async (message, allow) => {
      const author = await authorOf(message);
      if (author && !allowedBy(allow, author)) return false;
      // A 1:1 conversation's one person is its author.
      if (author && phoneOfId?.(message.conversationId)) return true;
      const people = (await peopleIn(message.conversationId)).filter(
        (p) =>
          p.id === message.authorId ||
          (!isOwnAuthor(connection.source, connection.externalId, p.id) &&
            !isOwnAccount(connection, p)),
      );
      let unknown = !author;
      for (const person of people) {
        const who = identityOf(person);
        if (who && allowedBy(allow, who)) continue;
        if (person.id !== message.authorId && phoneOfId) {
          own ??= channels.ownNumberAuthors(
            connection.organizationId,
            connection.id,
          );
          if ((await own).has(person.id)) continue;
        }
        if (who) return false;
        unknown = true;
      }
      return unknown ? null : true;
    },
  };
}

/**
 * How long after it was sent a message whose people Studio can't name yet
 * stays unoffered instead of refused for good: the hub's copy, which brings
 * the person a minute or two later, or the sweep judges it again.
 */
const IDENTITY_WAIT_MS = 15 * 60_000;

/**
 * Of a batch's stored messages, the ones its connections' policies let
 * through, by their index in `messages`: an index list, so a workflow step
 * records it as it is. The refused ones are marked offered, except one whose
 * people aren't known yet (`IDENTITY_WAIT_MS`); a hand-over among those
 * throws, so the source is told to send it again. One by the
 * connection's own account passes as it is. One deleted or withheld
 * (`gone`, a hand-over's) is judged like any other: let through, it could be
 * answered "none took it", and the source's agent would answer. Throws when
 * a policy can't be read (the messages stay unoffered); a lookup that fails
 * is the provider's to bound, and refuses the message.
 */
export async function gateChannelMessages(
  deps: PolicyGateDeps,
  messages: InsertedMessage[],
): Promise<number[]> {
  const byConnection = new Map<string, number[]>();
  messages.forEach((m, i) => {
    byConnection.set(m.connectionId, [
      ...(byConnection.get(m.connectionId) ?? []),
      i,
    ]);
  });
  const allowed: number[] = [];
  for (const [connectionId, indexes] of byConnection) {
    const loaded = await loadPolicy(deps, connectionId);
    const policy = loaded?.policy;
    const welcomes = !!(
      policy?.welcome_message && loaded?.provider?.policyApplied
    );
    if (!loaded || !policy || (!restricts(policy) && !welcomes)) {
      allowed.push(...indexes);
      continue;
    }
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
    const who =
      (context && provider?.policyIdentity?.(context)) ??
      storedIdentity(deps.channels, { ...loaded, id: connectionId });
    // Read only for the messages `addressed_only` would otherwise refuse.
    const unaddressed = policy.addressed_only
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
    const verdicts = await Promise.all(
      indexes.map(async (i): Promise<PolicyVerdict> => {
        const m = messages[i];
        if (!m || isOwnAuthor(loaded.source, loaded.externalId, m.authorId)) {
          return "allowed";
        }
        return judgeMessage(
          policy,
          m,
          who,
          isDirect(kinds.get(m.conversationId) ?? null),
        );
      }),
    );
    const refused: InsertedMessage[] = [];
    indexes.forEach((i, at) => {
      const m = messages[i];
      if (!m) return;
      if (verdicts[at] === "allowed") {
        allowed.push(i);
        return;
      }
      const waits =
        !provider?.policyIdentity &&
        (verdicts[at] === "unknown_author" || verdicts[at] === "unchecked") &&
        Date.now() - new Date(m.ts).getTime() < IDENTITY_WAIT_MS;
      if (waits && m.handedOver) {
        throw new Error("A hand-over's author isn't known yet");
      }
      if (!waits) refused.push(m);
      console.warn(
        JSON.stringify({
          event: "channels_policy_refused",
          connection_id: connectionId,
          source: loaded.source,
          scope: policy.allow?.scope ?? "room",
          reason: verdicts[at],
          ...(waits ? { waits } : {}),
        }),
      );
    });
    if (refused.length > 0) await deps.channels.markOffered(refused);
    const applied = provider?.policyApplied;
    if (applied && context) {
      const connectionMessages = indexes.flatMap((i) => messages[i] ?? []);
      const heard = policy.welcome_message
        ? await deps.channels.conversationsWithOtherMessages(
            loaded.organizationId,
            connectionId,
            connectionMessages,
          )
        : null;
      const outcomes: PolicyOutcome[] = indexes.flatMap((i, at) => {
        const message = messages[i];
        const verdict = verdicts[at];
        return message && verdict
          ? [
              {
                message,
                verdict,
                first: !!heard && !heard.has(message.conversationId),
              },
            ]
          : [];
      });
      await applied({ ...context, policy }, outcomes);
    }
  }
  return allowed.sort((a, b) => a - b);
}

/** `gateChannelMessages`, as the messages it lets through. */
export async function allowedMessages(
  deps: PolicyGateDeps,
  messages: InsertedMessage[],
): Promise<InsertedMessage[]> {
  if (messages.length === 0) return messages;
  const allowed = await gateChannelMessages(deps, messages);
  return allowed.flatMap((i) => messages[i] ?? []);
}
