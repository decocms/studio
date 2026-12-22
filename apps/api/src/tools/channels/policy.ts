/**
 * A channel connection's policy: whose messages Studio offers to the
 * organization's automations. It is the connection's own
 * (`channels.connection_policies`, set with CHANNELS_CONNECTION_POLICY_SET),
 * whatever the source, and it is applied once, after a batch is stored and
 * before it is offered (`policy-gate.ts`): a message it refuses is stored
 * like any other but offered to no automation, and a founder's DM it
 * refuses is answered by nobody.
 *
 * - `allow`: only people matching one of `email_domains` (exact, no
 *   subdomains) or `phones` (digits with the country code) are answered;
 *   `scope` says who must match: `room` (the default) everyone in the
 *   conversation, `author` the author of each message. Off with no list.
 * - `addressed_only`: only messages addressed to the connection's account
 *   (a DM, a mention, a reply to it) are offered. With `allow` in `author`
 *   scope it reads "only mentions from people at these domains".
 * - `block`: a message whose author matches is never offered, nor one whose
 *   author can't be identified at all. An author known only in part is
 *   checked on that part: a block by email misses one known only by phone.
 * - `welcome_message`: what the account says on first contact, where its
 *   provider can say it (deco.chat: when the bot is added to a room, and on
 *   a room's first answered line).
 *
 * Each provider says who people are (`PolicyIdentitySource`): deco.chat by
 * email, asking deco.chat; a worker's source from what Studio stored of
 * them (`channels.people`, and a WhatsApp author's phone from their id).
 */
import { z } from "zod";
import type { InsertedMessage } from "@/storage/channels";

export const MAX_WELCOME = 2_000;
export const MAX_POLICY_DOMAINS = 30;
const MAX_POLICY_ENTRIES = 500;

/** A domain as an email ends with it: lowercase labels, no leading `@`. */
const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;
const PHONE = /^\d{8,15}$/;

/** `domain` as stored: trimmed, lowercase, without a leading `@`. */
export const normalizeDomain = (domain: string) =>
  domain.trim().toLowerCase().replace(/^@+/, "");

/** Whether `domain`, as stored (`normalizeDomain`), is a domain an email can end with. */
export const isDomain = (domain: string) => DOMAIN.test(domain);

/** A phone as stored: its digits, country code first (E.164 without `+`). */
export const normalizePhone = (phone: string) => phone.replace(/\D/g, "");

const normalizeEmail = (email: string) => email.trim().toLowerCase();

// Checked as normalized; `tidyPolicy` stores them so.
const Domain = z
  .string()
  .max(254)
  .refine((d) => DOMAIN.test(normalizeDomain(d)), {
    message: "Not a domain: write example.com",
  });
const Phone = z
  .string()
  .max(32)
  .refine((p) => PHONE.test(normalizePhone(p)), {
    message: "Not a phone number: write it with its country code, +15550000000",
  });
const Email = z
  .string()
  .max(254)
  .refine((e) => EMAIL.test(normalizeEmail(e)), { message: "Not an email" });

export const POLICY_SCOPES = ["room", "author"] as const;
export type PolicyScope = (typeof POLICY_SCOPES)[number];

export const ChannelPolicySchema = z
  .object({
    allow: z
      .object({
        email_domains: z.array(Domain).max(MAX_POLICY_DOMAINS).optional(),
        phones: z.array(Phone).max(MAX_POLICY_ENTRIES).optional(),
        scope: z.enum(POLICY_SCOPES).optional(),
      })
      .strict()
      .optional()
      .describe(
        "Only people matching one of these are answered: an email at one of `email_domains` (exact, no subdomains) or one of `phones` (with the country code). `scope`: `room` (the default) needs everyone in the conversation to match, `author` the author of each message. Off with no list.",
      ),
    addressed_only: z
      .boolean()
      .optional()
      .describe(
        "Only messages addressed to the connection's account (a DM, a mention, a reply to it) are answered.",
      ),
    block: z
      .object({
        emails: z.array(Email).max(MAX_POLICY_ENTRIES).optional(),
        email_domains: z.array(Domain).max(MAX_POLICY_DOMAINS).optional(),
        phones: z.array(Phone).max(MAX_POLICY_ENTRIES).optional(),
      })
      .strict()
      .optional()
      .describe(
        "A message whose author matches one of these is never answered, nor one whose author the channel can't identify. An author known only by phone isn't caught by an email or a domain here, nor one known only by email by a phone.",
      ),
    welcome_message: z
      .string()
      .trim()
      .min(1)
      .max(MAX_WELCOME)
      .optional()
      .describe(
        "What the account says on first contact, where its channel can (deco.chat: when the bot is added to a room, and on a room's first answered line).",
      ),
  })
  .strict();

export type ChannelPolicy = z.output<typeof ChannelPolicySchema>;
export type PolicyAllow = NonNullable<ChannelPolicy["allow"]>;
type PolicyBlock = NonNullable<ChannelPolicy["block"]>;

/** A list normalized, without repeats; undefined when empty. */
const listed = (
  list: string[] | undefined,
  normalize: (s: string) => string,
) => {
  const out = [...new Set((list ?? []).map(normalize))];
  return out.length > 0 ? out : undefined;
};

/**
 * The policy as stored: lists without repeats, and nothing that is off (an
 * empty list, `addressed_only: false`). `allow` keeps a non-default scope
 * with no list, so a scope chosen before the list isn't lost.
 */
export function tidyPolicy(policy: ChannelPolicy): ChannelPolicy {
  const out: ChannelPolicy = {};
  const allowDomains = listed(policy.allow?.email_domains, normalizeDomain);
  const allowPhones = listed(policy.allow?.phones, normalizePhone);
  const allow = {
    ...(allowDomains ? { email_domains: allowDomains } : {}),
    ...(allowPhones ? { phones: allowPhones } : {}),
    ...(policy.allow?.scope === "author" ? { scope: "author" as const } : {}),
  };
  if (Object.keys(allow).length > 0) out.allow = allow;
  if (policy.addressed_only) out.addressed_only = true;
  const blockEmails = listed(policy.block?.emails, normalizeEmail);
  const blockDomains = listed(policy.block?.email_domains, normalizeDomain);
  const blockPhones = listed(policy.block?.phones, normalizePhone);
  const block = {
    ...(blockEmails ? { emails: blockEmails } : {}),
    ...(blockDomains ? { email_domains: blockDomains } : {}),
    ...(blockPhones ? { phones: blockPhones } : {}),
  };
  if (Object.keys(block).length > 0) out.block = block;
  const welcome = policy.welcome_message?.trim();
  if (welcome) out.welcome_message = welcome;
  return out;
}

/** A stored policy; null when none was ever set. Throws on one that doesn't parse. */
export function storedPolicy(raw: unknown): ChannelPolicy | null {
  if (raw === null || raw === undefined) return null;
  const parsed = ChannelPolicySchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("The channel connection's stored policy is malformed.");
  }
  return tidyPolicy(parsed.data);
}

/** Whether the allowlist is on: it has a list. */
const allowOn = (allow: PolicyAllow | undefined): allow is PolicyAllow =>
  !!(allow?.email_domains?.length || allow?.phones?.length);

/** Whether the policy can keep a message from being offered. */
export const restricts = (policy: ChannelPolicy) =>
  allowOn(policy.allow) || !!policy.block || !!policy.addressed_only;

/** Who someone is, as far as a policy matches them. */
export interface PolicyIdentity {
  emails: string[];
  phones: string[];
}

/**
 * Whether an address is a person's: the `.invalid` top-level domain
 * (deco.chat's bots and webhooks) never is.
 */
export const isPersonEmail = (email: string) =>
  !email.trim().toLowerCase().endsWith(".invalid");

/** Whether `email`'s domain is one of `domains`, exactly (no subdomains). */
export function emailAtDomains(
  email: string,
  domains: readonly string[],
): boolean {
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf("@");
  if (at < 1 || !isPersonEmail(address)) return false;
  return domains.includes(address.slice(at + 1));
}

/**
 * A phone as it is compared. Brazilian mobiles got a ninth digit, a 9 after
 * the area code, and WhatsApp still names many without it: both are the same
 * number. Without it, a mobile starts with 6 to 9; a landline starts with 2
 * to 5 and never has it.
 */
export const phoneKey = (phone: string) =>
  normalizePhone(phone).replace(/^(55[1-9][1-9])(?=[6-9]\d{7}$)/, "$&9");

const phonesOf = (identity: PolicyIdentity) =>
  identity.phones.filter((p) => PHONE.test(normalizePhone(p))).map(phoneKey);

/** A list's phones as they are compared, built once per list: a policy is
 *  read once per batch and its lists don't change after that. */
const phoneSets = new WeakMap<string[], Set<string>>();

const listsPhone = (list: string[] | undefined, who: PolicyIdentity) => {
  if (!list) return false;
  let phones = phoneSets.get(list);
  if (!phones) {
    phones = new Set(list.map(phoneKey));
    phoneSets.set(list, phones);
  }
  return phonesOf(who).some((p) => phones.has(p));
};

/** Whether anything a list could match is known of someone. */
const identified = (who: PolicyIdentity) =>
  who.emails.some((e) => e.trim()) || phonesOf(who).length > 0;

/** Whether someone matches the allowlist: an email at a domain, or a phone. */
export function allowedBy(allow: PolicyAllow, who: PolicyIdentity): boolean {
  const domains = allow.email_domains ?? [];
  return (
    who.emails.some((e) => emailAtDomains(e, domains)) ||
    listsPhone(allow.phones, who)
  );
}

/** Whether someone is on the block list. */
function blockedBy(block: PolicyBlock, who: PolicyIdentity): boolean {
  const emails = block.emails ?? [];
  return (
    who.emails.some((e) => emails.includes(normalizeEmail(e))) ||
    who.emails.some((e) => emailAtDomains(e, block.email_domains ?? [])) ||
    listsPhone(block.phones, who)
  );
}

/**
 * Whether one person may be answered on a connection with this policy:
 * not blocked (nor unidentified, with a block list), and on the allowlist
 * when it is on, whatever its scope (for one person's DM, the room is that
 * person). `addressed_only` is not about the person. No policy allows
 * everyone.
 */
export function personAllowed(
  policy: ChannelPolicy | null,
  who: PolicyIdentity,
): boolean {
  if (!policy) return true;
  if (policy.block && (!identified(who) || blockedBy(policy.block, who))) {
    return false;
  }
  return !allowOn(policy.allow) || allowedBy(policy.allow, who);
}

/** Why a message was or wasn't offered. Logged, never who wrote it. */
export type PolicyVerdict =
  | "allowed"
  | "not_addressed"
  | "blocked"
  | "not_allowed"
  /** With a block list on, nobody could say who wrote it. */
  | "unknown_author"
  /** With an allowlist on, the provider couldn't say who wrote it, or who is in the room. */
  | "unchecked";

/** How a provider says who people are, for one connection and batch. */
export interface PolicyIdentitySource {
  /** Who wrote the message; null when it can't say. */
  author(message: InsertedMessage): Promise<PolicyIdentity | null>;
  /**
   * Whether everyone in the message's conversation matches `allow` (its
   * bots and the connection's own account aside); null when it can't say.
   * A conversation with nobody in it doesn't match.
   */
  room(message: InsertedMessage, allow: PolicyAllow): Promise<boolean | null>;
}

/**
 * The verdict on one message. `addressed_only` first (it needs no lookup; a
 * message somebody wrote in a 1:1 conversation, `direct`, is addressed: the
 * hub's copy of one doesn't say so), then the block list on its author, then
 * the allowlist. Both fail closed: an author nobody can name may be one
 * blocked (`unknown_author`), and an author or a room the provider can't
 * name may be one not allowed (`unchecked`). Neither is offered.
 */
export async function judgeMessage(
  policy: ChannelPolicy,
  message: InsertedMessage,
  who: PolicyIdentitySource,
  direct = false,
): Promise<PolicyVerdict> {
  if (
    policy.addressed_only &&
    !message.addressedConnectionId &&
    !message.handedOver &&
    !(direct && message.authorId)
  ) {
    return "not_addressed";
  }
  let author: PolicyIdentity | null | undefined;
  if (policy.block) {
    author = await who.author(message);
    if (!author || !identified(author)) return "unknown_author";
    if (blockedBy(policy.block, author)) return "blocked";
  }
  const allow = policy.allow;
  if (!allowOn(allow)) return "allowed";
  if (allow.scope === "author") {
    if (author === undefined) author = await who.author(message);
    if (!author) return "unchecked";
    return allowedBy(allow, author) ? "allowed" : "not_allowed";
  }
  const all = await who.room(message, allow);
  return all === null ? "unchecked" : all ? "allowed" : "not_allowed";
}
