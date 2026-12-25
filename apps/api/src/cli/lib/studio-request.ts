import { getValidSession, SessionExpiredError } from "./get-valid-session";
import { RefreshFailedError } from "./refresh-session";
import { accessTokenFor, type Session } from "./session";

export interface SessionOptions {
  dataDir: string;
  /** Studio to use (host-keyed). Omit for the first session on disk. */
  target?: string;
  fetch?: typeof fetch;
  /** Returns the current time in milliseconds. Defaults to Date.now. */
  now?: () => number;
}

export interface RequestIo {
  /** Injectable for tests. Defaults to reading all of stdin. */
  readStdin?: () => Promise<Uint8Array<ArrayBuffer>>;
  /** Injectable for tests. Defaults to writing to stdout. */
  output?: (chunk: Uint8Array) => Promise<void>;
}

/** A request body plus the content type its source implies. */
export interface RequestBody {
  bytes: Uint8Array<ArrayBuffer> | string;
  contentType: string;
}

function loginHint(target: string | undefined): string {
  return target
    ? `decocms auth login --target ${target}`
    : "decocms auth login";
}

/**
 * What to do when the session stops working. A session without a refresh token
 * may have been provided by the environment (a Studio sandbox run), where
 * logging in is not an option.
 */
function renewAdvice(target: string, refreshable: boolean): string {
  const login = `Run \`${loginHint(target)}\``;
  return refreshable
    ? `${login} to authenticate again.`
    : `If this session was provided by the environment (e.g. a Studio sandbox run), report this error instead of logging in. Otherwise: ${login}.`;
}

/**
 * Returns a valid (refreshed if needed) session, or null after telling the
 * user how to log in.
 */
export async function requireSession(
  options: SessionOptions,
): Promise<Session | null> {
  const hint = loginHint(options.target);
  let session: Session | null;
  try {
    session = await getValidSession(options);
  } catch (err) {
    if (err instanceof SessionExpiredError) {
      console.error(`${err.message}. ${renewAdvice(err.target, false)}`);
      return null;
    }
    if (err instanceof RefreshFailedError && err.kind === "transient") {
      console.error(
        `Could not refresh session: ${err.message}. Run \`${hint}\` to authenticate.`,
      );
      return null;
    }
    throw err;
  }
  if (!session) {
    console.error(`Not logged in. Run \`${hint}\` to authenticate.`);
  }
  return session;
}

const JSON_TYPE = "application/json";

/**
 * Resolves a `--data` value: `@-` reads stdin, `@<file>` reads the file and
 * types it by extension, anything else is the literal body. Literals and
 * stdin are typed as JSON, the common case for both.
 */
export async function readDataArg(
  data: string | undefined,
  readStdin: () => Promise<Uint8Array<ArrayBuffer>> = defaultReadStdin,
): Promise<RequestBody | undefined> {
  if (data === undefined) return undefined;
  if (data === "@-") {
    return { bytes: await readStdin(), contentType: JSON_TYPE };
  }
  if (data.startsWith("@")) {
    const file = Bun.file(data.slice(1));
    return {
      bytes: new Uint8Array(await file.arrayBuffer()),
      contentType: file.type,
    };
  }
  return { bytes: data, contentType: JSON_TYPE };
}

/** The org slug of an org-scoped route (`/api/<slug>/...`), if `pathname` is one. */
function orgOfApiPath(pathname: string): string | undefined {
  const segment = /^\/api\/([^/]+)/.exec(pathname)?.[1];
  if (!segment) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/**
 * Sends an authenticated request to the session's studio. `path` must resolve
 * to the same origin as the session, so the token never leaves that studio.
 * The token is the one the session holds for the path's org (see
 * `accessTokenFor`).
 */
export async function studioFetch(
  session: Session,
  path: string,
  init: {
    method: string;
    headers?: Headers;
    body?: RequestBody;
    fetch?: typeof fetch;
  },
): Promise<Response> {
  const origin = new URL(session.target).origin;
  const url = new URL(path, session.target);
  if (!path.startsWith("/") || url.origin !== origin) {
    throw new Error(
      `Path must start with "/" and stay on ${origin}; got "${path}".`,
    );
  }
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", init.body.contentType);
  }
  headers.set(
    "authorization",
    `Bearer ${accessTokenFor(session, orgOfApiPath(url.pathname))}`,
  );
  return (init.fetch ?? fetch)(url, {
    method: init.method,
    headers,
    body: init.body?.bytes,
  });
}

/**
 * Streams the response body to stdout (error bodies too, so callers can parse
 * them) and returns the exit code: 0 for 2xx, 1 otherwise.
 */
export async function writeResponse(
  res: Response,
  session: Session,
  output: (chunk: Uint8Array) => Promise<void> = (chunk) =>
    writeStdout(chunk, res.ok ? 0 : 1),
): Promise<number> {
  if (!res.ok) {
    console.error(`HTTP ${res.status} ${res.statusText}`.trim());
    if (res.status === 401) {
      console.error(renewAdvice(session.target, Boolean(session.refreshToken)));
    }
  }
  if (res.body) {
    for await (const chunk of res.body) {
      await output(chunk);
    }
  }
  return res.ok ? 0 : 1;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function defaultReadStdin(): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await Bun.stdin.arrayBuffer());
}

/** Ends the process with `exitCode` when the reader has enough, as `| head`. */
function writeStdout(chunk: Uint8Array, exitCode: number): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(chunk, (err) => {
      // Thrown, this error would wait for the copy of the response that
      // `tools call` reads only later, and the process would never end.
      if (err && "code" in err && err.code === "EPIPE") process.exit(exitCode);
      if (err) reject(err);
      else resolve();
    });
  });
}
