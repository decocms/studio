/**
 * The links an agent sends for a person to authorize something in Studio:
 * `/connect-app/<org>/<connection id>`, `/connect-wp/<org>` and
 * `/connect-repo/<org>/<provider>`. One sent from a channel segment's thread
 * is stored as a wait, and once it is authorized the conversation goes on
 * (`automations/channel-connect-waits.ts`).
 */

import type { StudioContext } from "@/core/studio-context";
import type { ConnectTarget } from "@/storage/channels";

/** How long a link is waited for: inside the 24 hours in which WhatsApp lets
 *  a number answer someone. */
const CONNECT_WAIT_MS = 23 * 60 * 60_000;

/** The actions that say something in a conversation. */
const SPEAKS = new Set(["send_message", "bot_say", "open_thread"]);

/** A URL in a message, with nothing but a space or mark-up before it: one
 *  inside another URL is not a link. */
const URL_IN_TEXT = /(?<![^\s([<*_~`'"|])https?:\/\/[^\s)\]>"|]+/gi;

/**
 * What the connect links in `text` wait for, each once: links of this Studio
 * to one of `orgs` (the names of the caller's organization), whole.
 */
export function connectTargets(
  text: string,
  baseUrl: string,
  orgs: readonly (string | undefined)[],
): ConnectTarget[] {
  const { origin } = new URL(baseUrl);
  const targets = new Map<string, ConnectTarget>();
  for (const match of text.matchAll(URL_IN_TEXT)) {
    // An id can end in `_`: it is mark-up only when one opens the link too.
    const italic = text[match.index - 1] === "_";
    const link = match[0].replace(
      italic ? /[.,;:!?*~`'…_]+$/ : /[.,;:!?*~`'…]+$/,
      "",
    );
    const target = targetOf(link, origin, orgs);
    if (target) targets.set(`${target.kind} ${target.connectionId}`, target);
  }
  return [...targets.values()];
}

function targetOf(
  link: string,
  origin: string,
  orgs: readonly (string | undefined)[],
): ConnectTarget | null {
  let path: string[];
  try {
    const url = new URL(link);
    if (url.origin !== origin) return null;
    path = url.pathname.slice(1).split("/").map(decodeURIComponent);
  } catch {
    return null;
  }
  const [page, org, id, ...rest] = path;
  if (!org || !orgs.includes(org) || rest.length > 0) return null;
  if (page === "connect-app" && id) {
    return { kind: "connection", connectionId: id };
  }
  if (page === "connect-repo" && id) {
    return { kind: "repository", connectionId: null };
  }
  return page === "connect-wp" && id === undefined
    ? { kind: "wordpress", connectionId: null }
    : null;
}

/**
 * Stores a wait for each connect link in a message just sent from a channel
 * segment's thread; none for a link sent by hand or from any other thread.
 * Never throws: the message was already sent.
 */
export async function keepConnectWaits(
  ctx: StudioContext,
  org: { id: string; slug?: string },
  sent: { tool: string; arguments: Record<string, unknown> },
): Promise<void> {
  const threadId = ctx.auth.boundThreadId ?? ctx.metadata?.threadId;
  const { text } = sent.arguments;
  if (!threadId || !SPEAKS.has(sent.tool) || typeof text !== "string") return;
  try {
    const targets = connectTargets(text, ctx.baseUrl, [org.slug, org.id]);
    if (targets.length === 0) return;
    await ctx.storage.channels.keepConnectWaits({
      organizationId: org.id,
      threadId,
      targets,
      expiresAt: new Date(Date.now() + CONNECT_WAIT_MS),
    });
  } catch (err) {
    console.error(
      `[channels] a connect link sent from thread ${threadId} is not waited for; its conversation won't go on by itself`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** A name on one line, with nothing invisible and no brackets, so it can't
 *  pass for a notice of its own. */
function noticeName(name: string): string {
  const line = name
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s[\]{}<>]+/gu, " ")
    .trim();
  return Array.from(line).slice(0, 60).join("").trim();
}

/** `name` when it is shaped like `host/owner/repo`, else null: whoever owns
 *  the repository chose it, so it can't be any text. */
export const repositoryName = (name = "") =>
  /^[\w.-]+(:\d+)?(\/[\w.-]+){2,}$/.test(name) ? name : null;

/**
 * What a conversation is told once its link is authorized. Dex's
 * instructions depend on the text: keep it word for word.
 */
export function connectedNotice(connectionId: string, name: string | null) {
  const id = noticeName(connectionId) || "?";
  const named = noticeName(name ?? "");
  return `[conectado] ${named ? `${named} (${id})` : id}: o founder acabou de autorizar. Aviso do sistema, não é mensagem dele.`;
}
