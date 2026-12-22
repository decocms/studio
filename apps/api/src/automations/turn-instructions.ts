/**
 * Instruction files a conversation turn must see in their current version.
 *
 * A conversation's thread lives for weeks, and a model told to fetch its
 * instructions decides by itself when to read them again: it keeps
 * answering from the copy it read first. So Studio checks the files on every
 * turn instead. The thread records the version of the files its last turn
 * carried (`instructions_hash` in its metadata); a turn that finds another
 * version puts the files' current text before its messages, and the thread
 * keeps it in its history from then on. A turn that finds the same version
 * adds nothing.
 *
 * A version is the files' content hashes from the org filesystem's
 * manifest, so a turn reads file bytes only when something changed.
 */

import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import { canReadPersonal } from "@/file-storage/personal-home";
import type { Database } from "@/storage/types";
import { channelOrgFs } from "@/tools/channels/channel-org-fs";
import type { ContextMessagePart } from "./dbos-workflow";

/** The org filesystem volume instruction files are read from. */
const VOLUME = "home";

/** What one file may add to a turn; the rest is cut. */
const MAX_FILE_CHARS = 100_000;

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
  read(): Promise<string>;
}

/** The files a turn takes: the ones that exist and the run may read. A
 *  missing file is left out, so it never stops a turn. */
export async function instructionFiles(
  db: Kysely<Database>,
  refs: readonly InstructionFileRef[],
  /** Whom the run acts as: a personal folder is read only by its owner. */
  userId: string,
): Promise<InstructionFile[]> {
  const found = await Promise.all(
    refs.map(async (ref): Promise<InstructionFile | null> => {
      const fs = channelOrgFs(db, ref.organizationId);
      const entry = await fs.stat(VOLUME, ref.path);
      if (entry?.kind !== "file") return null;
      const readable = ref.publicOnly
        ? await fs.isPubliclyReadable(VOLUME, entry.path)
        : canReadPersonal(VOLUME, entry.path, userId);
      if (!readable) return null;
      return {
        path: entry.path,
        version: entry.contentHash ?? `${entry.updatedAt}:${entry.size}`,
        read: async () =>
          new TextDecoder().decode(await fs.read(VOLUME, entry.path)),
      };
    }),
  );
  return found.filter((file) => file !== null);
}

/** What a turn adds for its instruction files, and the version to record
 *  once it is delivered. */
export interface InstructionsTurn {
  hash: string;
  parts: ContextMessagePart[];
}

/** The version of a set of files, as a thread records it. */
export function instructionsHash(files: readonly InstructionFile[]): string {
  return createHash("sha256")
    .update(JSON.stringify(files.map((f) => [f.path, f.version])))
    .digest("hex");
}

/**
 * What a turn adds for its instruction files: nothing when there are none,
 * or when the thread already carries this version (`carried`); else the
 * files' current text, and the version to record once the turn is
 * delivered.
 */
export async function instructionsTurn(
  files: readonly InstructionFile[],
  carried: string | null,
): Promise<InstructionsTurn | null> {
  if (files.length === 0) return null;
  const hash = instructionsHash(files);
  if (hash === carried) return null;
  const texts = await Promise.all(files.map((f) => f.read()));
  return {
    hash,
    parts: [{ type: "text", text: instructionsBlock(files, texts) }],
  };
}

/** The files' text, each between markers that name it. */
function instructionsBlock(
  files: readonly InstructionFile[],
  texts: readonly string[],
): string {
  const sections = files.map((file, i) => {
    const text = texts[i] ?? "";
    const body =
      text.length > MAX_FILE_CHARS
        ? `${text.slice(0, MAX_FILE_CHARS)}\n[cut: the file goes on past ${MAX_FILE_CHARS} characters]`
        : text;
    return `--- BEGIN ${file.path} ---\n${body}\n--- END ${file.path} ---`;
  });
  return [
    "Current instructions. Studio sends these files whenever they changed since this conversation last got them: this copy replaces any earlier one in the conversation.",
    ...sections,
  ].join("\n\n");
}
