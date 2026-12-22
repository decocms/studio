/**
 * Instruction files a conversation turn must see in their current version.
 *
 * A conversation's thread lives for weeks, and a model told to fetch its
 * instructions decides by itself when to read them again: it keeps
 * answering from the copy it read first. So Studio checks the files on every
 * queued turn instead. A turn that finds the thread's model without their
 * current version puts their text before its messages, and its own message
 * records which version that was (`instructionsHash` in its metadata). A
 * message that joins a running turn carries nothing: the next queued turn
 * does.
 *
 * What the model has is read from those stored messages
 * (`carriedInstructions`), so a turn whose run failed doesn't count, and the
 * next one carries the files again. An automation whose runs always fail
 * sends them once per turn, never more: the turn caps bound that, and no
 * model session keeps the copies.
 *
 * A version is the files' content hashes from the org filesystem's
 * manifest, so a turn reads file bytes only when something changed.
 */

import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import { normalizeFsPath } from "@/file-storage/org-fs-path";
import { isPersonalPath } from "@/file-storage/personal-home";
import type { InstructionCarrier } from "@/storage/thread-message-parts";
import type { Database } from "@/storage/types";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import type { ContextMessagePart } from "./dbos-workflow";

/** The org filesystem volume instruction files are read from. */
const VOLUME = "home";

/** What one file, and all of them, may add to a turn. A file over either is
 *  left out whole: instructions cut short could say something else. */
const MAX_FILE_BYTES = 100_000;
const MAX_TOTAL_BYTES = 200_000;

/** A file in an organization's `home` volume. `publicOnly`: another
 *  organization's file, read only while it is shared by link. */
export interface InstructionFileRef {
  organizationId: string;
  path: string;
  publicOnly: boolean;
}

/** A file found, with its current version. */
export interface InstructionFile {
  path: string;
  version: string;
  size: number;
  read(): Promise<string>;
}

/** The files a turn takes: the ones that exist and may be in a thread the
 *  org reads. A missing file is left out, so it never stops a turn. */
export async function instructionFiles(
  db: Kysely<Database>,
  refs: readonly InstructionFileRef[],
): Promise<InstructionFile[]> {
  const found = await Promise.all(
    refs.map(async (ref): Promise<InstructionFile | null> => {
      const fs = channelOrgFs(db, ref.organizationId);
      const entry = await fs.stat(VOLUME, ref.path);
      if (entry?.kind !== "file") return null;
      // No member's folder, the creator's included: whoever may edit the
      // trigger names these files, and others read the thread. A path that
      // decodes to another one could lead there when it is read.
      if (
        isPersonalPath(VOLUME, entry.path) ||
        normalizeFsPath(entry.path) !== entry.path
      ) {
        console.warn(
          `[automations] instruction file ${entry.path} left out: it is, or may lead to, a personal file`,
        );
        return null;
      }
      if (
        ref.publicOnly &&
        !(await fs.isPubliclyReadable(VOLUME, entry.path))
      ) {
        return null;
      }
      return {
        path: entry.path,
        version: entry.contentHash ?? `${entry.updatedAt}:${entry.size}`,
        size: entry.size,
        read: async () =>
          new TextDecoder().decode(await fs.read(VOLUME, entry.path)),
      };
    }),
  );
  return found.filter((file) => file !== null);
}

/**
 * The version a Claude Code thread's model has: the newest carried by a
 * message whose run ended well, or by one still to be answered (`pending`,
 * the thread gate's message ids). `carriers`: newest first.
 */
export function carriedInstructions(
  carriers: readonly InstructionCarrier[],
  pending: readonly string[],
): string | null {
  const isPending = (id: string) =>
    // A failed turn run again waits as `<id>:retry-<n>`.
    pending.some((p) => p === id || p.startsWith(`${id}:`));
  return carriers.find((c) => c.read || isPending(c.messageId))?.hash ?? null;
}

/** What a turn adds for its instruction files, and their version. */
export interface InstructionsTurn {
  hash: string;
  parts: ContextMessagePart[];
}

/** The version of a set of files. */
export function instructionsHash(
  files: readonly Pick<InstructionFile, "path" | "version">[],
): string {
  return createHash("sha256")
    .update(JSON.stringify(files.map((f) => [f.path, f.version])))
    .digest("hex");
}

/** The files that fit, in order. */
function withinCaps(files: readonly InstructionFile[]): InstructionFile[] {
  let total = 0;
  return files.filter((file) => {
    if (file.size > MAX_FILE_BYTES || total + file.size > MAX_TOTAL_BYTES) {
      console.warn(
        `[automations] instruction file ${file.path} left out: ${file.size} bytes (at most ${MAX_FILE_BYTES} a file, ${MAX_TOTAL_BYTES} in all)`,
      );
      return false;
    }
    total += file.size;
    return true;
  });
}

/**
 * What a turn adds for its instruction files: nothing when there are none,
 * or when the thread's model has this version (`carried`); else the files'
 * current text. A file that can't be read is left out of the text and of the
 * version, so the others are sent once, and it is tried again every turn.
 */
export async function instructionsTurn(
  files: readonly InstructionFile[],
  carried: string | null,
): Promise<InstructionsTurn | null> {
  const wanted = withinCaps(files);
  if (wanted.length === 0 || instructionsHash(wanted) === carried) return null;
  const sent = (
    await Promise.all(
      wanted.map(async ({ path, version, read }) => {
        try {
          return { path, version, text: await read() };
        } catch (err) {
          console.error(
            `[automations] instruction file ${path} left out: not read`,
            err,
          );
          return null;
        }
      }),
    )
  ).filter((file) => file !== null);
  const hash = instructionsHash(sent);
  if (sent.length === 0 || hash === carried) return null;
  return { hash, parts: [{ type: "text", text: instructionsBlock(sent) }] };
}

/** The files' text, each between markers that name it. */
function instructionsBlock(
  files: readonly { path: string; text: string }[],
): string {
  return [
    "Current instructions. Studio sends these files whenever they changed since this conversation last got them: this copy replaces any earlier one in the conversation.",
    ...files.map(
      ({ path, text }) => `--- BEGIN ${path} ---\n${text}\n--- END ${path} ---`,
    ),
  ].join("\n\n");
}
