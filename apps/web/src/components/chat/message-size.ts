/**
 * Keeps a user turn's `POST /messages` body under the route's byte cap.
 *
 * An attachment's bytes ride in the message parts (as a base64 `data:` URL).
 * The composer's file chips in `metadata.tiptapDoc` carried the same base64
 * again, so one 10 MB file came to ~27 MB on the wire and the route refused
 * it with a 413. The doc is stripped to a reference before sending, and the
 * chips get their preview back from the matching part when rendered.
 */

import { MAX_CHAT_MESSAGE_BODY_BYTES } from "@decocms/shared/chat";
import { parseStudioStorageKey } from "@decocms/shared/harness/studio-storage-uri";
import type { TiptapDoc, TiptapNode } from "@decocms/shared/tiptap";
import type { UIMessage } from "ai";
import { derivePartsFromTiptapDoc, fileMarker } from "./derive-parts.ts";
import type { ChatMessage } from "./types.ts";

/** Room left for the rest of the body: the system prompt and request options. */
const BODY_OVERHEAD_BYTES = 512 * 1024;

const MAX_USER_MESSAGE_BYTES =
  MAX_CHAT_MESSAGE_BODY_BYTES - BODY_OVERHEAD_BYTES;

function mapFileNodes(
  doc: TiptapDoc,
  map: (attrs: Record<string, unknown>) => Record<string, unknown>,
): TiptapDoc {
  const walk = (node: TiptapNode): TiptapNode => {
    const next: TiptapNode =
      node.type === "file" && node.attrs
        ? { ...node, attrs: map(node.attrs) }
        : node;
    return Array.isArray(next.content)
      ? { ...next, content: next.content.map(walk) }
      : next;
  };
  return { ...doc, content: doc.content.map(walk) };
}

/** The doc with each file chip's base64 `data` removed; name, mimeType, size
 *  and id stay so the chip still renders. */
export function stripFileDataFromTiptapDoc(
  doc: TiptapDoc | undefined,
): TiptapDoc | undefined {
  if (!doc) return doc;
  return mapFileNodes(doc, (attrs) => {
    if (!("data" in attrs)) return attrs;
    const { data: _data, ...rest } = attrs;
    return rest;
  });
}

/**
 * Gives each file chip without `data` a `url` from the message's file part
 * with the same marker, in order, so an image chip keeps its preview. A
 * persisted part holds a `studio-storage://` reference; it maps to the org's
 * files route.
 */
export function resolveFileNodeSources(
  doc: TiptapDoc,
  parts: UIMessage["parts"],
  orgSlug: string,
): TiptapDoc {
  const urlsByMarker = new Map<string, string[]>();
  for (const part of parts) {
    if (part.type !== "file" || !part.filename) continue;
    const urls = urlsByMarker.get(part.filename) ?? [];
    urls.push(part.url);
    urlsByMarker.set(part.filename, urls);
  }
  if (urlsByMarker.size === 0) return doc;

  return mapFileNodes(doc, (attrs) => {
    if (attrs.data || attrs.url || typeof attrs.name !== "string") return attrs;
    const url = urlsByMarker.get(fileMarker(attrs.name))?.shift();
    if (!url) return attrs;
    const key = parseStudioStorageKey(url);
    return {
      ...attrs,
      url: key === null ? url : `/api/${orgSlug}/files/${key}`,
    };
  });
}

/** UTF-8 size of the message as it is serialized into the POST body. */
function messageBodyBytes(
  message: Pick<ChatMessage, "parts" | "metadata">,
): number {
  return new TextEncoder().encode(JSON.stringify(message)).byteLength;
}

export function exceedsMessageBodyLimit(
  message: Pick<ChatMessage, "parts" | "metadata">,
): boolean {
  return messageBodyBytes(message) > MAX_USER_MESSAGE_BYTES;
}

/** Whether a composer draft, sent as it stands, would be over the cap. */
export function draftExceedsMessageBodyLimit(
  doc: TiptapDoc | undefined,
): boolean {
  return exceedsMessageBodyLimit({
    parts: derivePartsFromTiptapDoc(doc),
    metadata: { tiptapDoc: stripFileDataFromTiptapDoc(doc) },
  });
}

/** The cap in the terms a person picks files by: raw MB of attachments,
 *  before base64 grows them by a third. */
export const MAX_ATTACHMENTS_MB = Math.floor(
  (MAX_USER_MESSAGE_BYTES * 3) / 4 / (1024 * 1024),
);
