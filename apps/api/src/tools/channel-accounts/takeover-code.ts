/**
 * The proof that whoever spends a claim handing an org over holds the
 * claim's channel account: a code Studio sends to that account's direct
 * chat with the deployment's number, through the same source connection the
 * provisioned org's DM channel uses (`CHANNELS_PROVISION_DM_CONNECTION_ID`).
 * Studio keeps only an HMAC of it; the code is never logged or returned.
 */
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { Kysely } from "kysely";
import { DEX_EMAIL } from "@decocms/shared/auth/bot-account";
import { getSigningKey } from "@/core/signing-key";
import type { ChannelAccountRef } from "@/storage/channel-accounts";
import { ChannelsStorage } from "@/storage/channels";
import type { Database } from "@/storage/types";
import { bindAction } from "@/tools/channels/action-binding";
import { callWorkerTool, workerOf } from "@/tools/channels/worker";
import { DM_SOURCE_CONNECTION_ENV, dmConversationId } from "./dm-channel";

const CODE_DIGITS = 6;

export function newTakeoverCode(): string {
  return randomInt(0, 10 ** CODE_DIGITS)
    .toString()
    .padStart(CODE_DIGITS, "0");
}

export const isTakeoverCodeShape = (code: string) =>
  new RegExp(`^\\d{${CODE_DIGITS}}$`).test(code);

/** Bound to the claim and the person: a hash is useless for any other pair. */
export function hashTakeoverCode(input: {
  claimId: string;
  userId: string;
  code: string;
}): string {
  return createHmac("sha256", getSigningKey())
    .update(`channel-takeover:${input.claimId}:${input.userId}:${input.code}`)
    .digest("base64url");
}

export function takeoverCodeMatches(
  stored: string,
  input: { claimId: string; userId: string; code: string },
): boolean {
  const a = Buffer.from(stored);
  const b = Buffer.from(hashTakeoverCode(input));
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The account as a person can recognize it without the page showing it
 * whole: a phone's country code and last four digits.
 */
export function maskedAccount(ref: ChannelAccountRef): string {
  const id = ref.accountId;
  if (/^\d{8,}$/.test(id)) return `+${id.slice(0, 2)} ••• ${id.slice(-4)}`;
  if (id.length <= 4) return "•••";
  return `${id.slice(0, 2)}•••${id.slice(-2)}`;
}

interface TakeoverCodeSender {
  send(text: string): Promise<void>;
}

/**
 * How a code reaches the account's direct chat, or null when this Studio
 * can't send one there: no source connection configured, a channel or
 * account with no direct chat Studio can address (only a WhatsApp phone, on
 * a Cloud API number), a source that isn't linked to the channels hub, or no
 * worker for it. The message goes out as the number, recorded as Dex's.
 */
export async function takeoverCodeSender(
  db: Kysely<Database>,
  account: ChannelAccountRef,
): Promise<TakeoverCodeSender | null> {
  const sourceId = process.env[DM_SOURCE_CONNECTION_ENV]?.trim();
  if (!sourceId) return null;
  const conversation = dmConversationId(account);
  if (!conversation) return null;
  const channels = new ChannelsStorage(db);
  const source = await channels.connectionById(sourceId);
  if (!source || source.virtual || !source.linked) return null;
  if (source.source !== account.channel) return null;
  const target = await channels.actionTarget(source.organizationId, source.id);
  if (!target?.linked) return null;
  const bind = (text: string) =>
    bindAction(
      target.source,
      "send_message",
      { group_jid: conversation, text },
      target.externalId,
      { kind: target.kind },
    );
  try {
    workerOf(target.source);
    // Refuses a direct chat on a number that isn't a Cloud API one.
    bind("");
  } catch {
    return null;
  }
  return {
    async send(text) {
      await callWorkerTool(
        target.source,
        "send_message",
        bind(text).arguments,
        {
          viewer: DEX_EMAIL,
        },
      );
    },
  };
}

/** The direct message, in Portuguese and English, naming who asked. */
export function takeoverCodeMessage(input: {
  code: string;
  email: string;
  organizationName: string;
  minutes: number;
}): string {
  const { code, email, organizationName: org, minutes } = input;
  return [
    `Seu código do deco Studio: ${code}`,
    `Ele vincula este número a ${email} e passa a organização "${org}" para essa conta. Digite-o só na página onde você pediu o código e não o envie para ninguém. Vale por ${minutes} minutos. Se não foi você, ignore esta mensagem.`,
    "",
    `Your deco Studio code: ${code}`,
    `It links this number to ${email} and hands them the organization "${org}". Enter it only on the page where you asked for it and don't send it to anyone. It expires in ${minutes} minutes. If this wasn't you, ignore this message.`,
  ].join("\n");
}
