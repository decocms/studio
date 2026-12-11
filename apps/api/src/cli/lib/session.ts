import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

/** Studio the CLI talks to when no `--target` is given. */
export const DEFAULT_TARGET = "https://studio.decocms.com";

export interface Session {
  /** OAuth issuer / decocms target (e.g. https://studio.decocms.com). */
  target: string;
  /** Dynamically-registered OAuth client id for this CLI install. */
  clientId: string;
  /** OIDC subject identifier (stable per user). */
  user: { sub: string; email?: string; name?: string };
  /** Bearer token used for API authentication. */
  accessToken: string;
  /** Refresh token for renewing the access token (when granted). */
  refreshToken?: string;
  /** Unix epoch (seconds) when accessToken expires, when known. */
  expiresAt?: number;
  /** ISO timestamp when this session was minted. */
  createdAt: string;
  /**
   * A token per org slug, used instead of `accessToken` for requests to that
   * org. Only a Studio sandbox run's session has it.
   */
  orgTokens?: Record<string, { accessToken: string; expiresAt?: number }>;
}

/**
 * Path to the session file for a studio. Sessions are keyed by studio host
 * so multiple studios (prod, staging, …) coexist in one data dir.
 */
export function sessionPath(dataDir: string, target: string): string {
  return join(dataDir, `session.${sessionKey(target)}.json`);
}

/** Filename-safe key derived from a studio's host (incl. port). */
function sessionKey(target: string): string {
  let host = target;
  try {
    host = new URL(target).host;
  } catch {
    // not a URL — fall through with the raw string
  }
  return host.replace(/[^a-zA-Z0-9.-]/g, "_") || "default";
}

async function readSessionFile(path: string): Promise<Session | null> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!isSession(parsed)) return null;
    return withValidOrgTokens(parsed);
  } catch {
    return null;
  }
}

/** All host-keyed session file paths in `dataDir`. */
async function listSessionPaths(dataDir: string): Promise<string[]> {
  try {
    const names = await readdir(dataDir);
    return names
      .filter((n) => /^session\..+\.json$/.test(n))
      .map((n) => join(dataDir, n));
  } catch {
    return [];
  }
}

/**
 * Reads the host-keyed session for `target`. With no `target`, prefers the
 * default studio's session, then falls back to the first host-keyed session
 * on disk. Without the preference, a stale session for another host (e.g. a
 * local dev studio) that sorts first would shadow a valid prod login.
 */
export async function readSession(
  dataDir: string,
  target?: string,
): Promise<Session | null> {
  if (target) {
    return readSessionFile(sessionPath(dataDir, target));
  }
  const preferred = await readSessionFile(sessionPath(dataDir, DEFAULT_TARGET));
  if (preferred) return preferred;
  for (const path of await listSessionPaths(dataDir)) {
    const session = await readSessionFile(path);
    if (session) return session;
  }
  return null;
}

export async function writeSession(
  dataDir: string,
  session: Session,
): Promise<void> {
  const path = sessionPath(dataDir, session.target);
  await mkdir(dirname(path), { recursive: true });
  // Write to a temp path, force mode 0600 (writeFile's `mode` is ignored when
  // overwriting an existing file), then atomically rename into place.
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/**
 * Removes session files. With `target`, removes just that studio's session;
 * without, removes every session file in the dir (full logout).
 */
export async function clearSession(
  dataDir: string,
  target?: string,
): Promise<void> {
  if (target) {
    await rm(sessionPath(dataDir, target), { force: true });
    return;
  }
  for (const path of await listSessionPaths(dataDir)) {
    await rm(path, { force: true });
  }
}

/** The token for requests to `org`: its own when the session has one, else `accessToken`. */
export function accessTokenFor(session: Session, org: string | undefined) {
  const own =
    org !== undefined &&
    session.orgTokens &&
    Object.hasOwn(session.orgTokens, org)
      ? session.orgTokens[org]
      : undefined;
  return own?.accessToken ?? session.accessToken;
}

/**
 * Drops `orgTokens` entries that are not a token, and the field when it is not
 * a map: a bad entry falls back to `accessToken` instead of failing the load.
 */
function withValidOrgTokens(session: Session): Session {
  const { orgTokens, ...rest } = session;
  if (orgTokens === undefined) return session;
  if (!orgTokens || typeof orgTokens !== "object" || Array.isArray(orgTokens)) {
    return rest;
  }
  const valid = Object.entries(orgTokens as Record<string, unknown>).flatMap(
    ([org, entry]) => {
      if (!entry || typeof entry !== "object") return [];
      const { accessToken, expiresAt } = entry as Record<string, unknown>;
      if (typeof accessToken !== "string" || accessToken === "") return [];
      return [
        [
          org,
          typeof expiresAt === "number"
            ? { accessToken, expiresAt }
            : { accessToken },
        ] as const,
      ];
    },
  );
  return valid.length > 0
    ? { ...rest, orgTokens: Object.fromEntries(valid) }
    : rest;
}

function isSession(value: unknown): value is Session {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (
    typeof v.target !== "string" ||
    typeof v.clientId !== "string" ||
    typeof v.accessToken !== "string" ||
    typeof v.createdAt !== "string"
  ) {
    return false;
  }
  if (!v.user || typeof v.user !== "object") return false;
  const u = v.user as Record<string, unknown>;
  if (typeof u.sub !== "string") return false;
  // A non-numeric expiresAt would make isExpired()'s NaN comparison always false.
  if (v.refreshToken !== undefined && typeof v.refreshToken !== "string") {
    return false;
  }
  if (v.expiresAt !== undefined && typeof v.expiresAt !== "number") {
    return false;
  }
  return true;
}
