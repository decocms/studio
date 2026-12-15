/**
 * In-memory GitHub Git Data API stub for the sandbox-less decofile e2e suite.
 *
 * The studio server's decofile routes talk to GitHub exclusively through the
 * Git Data (+ merges/pulls/compare) endpoints, all rooted at
 * `GITHUB_API_BASE_URL`. Pointing that env at this stub lets the whole
 * read/patch/publish/status surface run hermetically — tests must never reach
 * api.github.com.
 *
 * Black-box: the studio server reaches this over HTTP only — no app imports.
 * Uses `node:http` (NOT `Bun.serve`) so it typechecks under the suite's Node
 * types and runs under either node or bun (same rationale as
 * reports-upgrade-mock.ts).
 *
 * Git model (per "owner/repo"):
 *   - blobs:   content-addressed utf-8 strings
 *   - trees:   flat `path -> blobSha` maps (recursive listing is trivial)
 *   - commits: `{treeSha, parents, message}` with deterministic 40-hex shas
 *   - refs:    `branch -> commitSha`
 *
 * GitHub-shaped endpoints (only what the decofile client calls):
 *   GET   /repos/{o}/{r}                              -> { id, full_name, private, html_url, default_branch }
 *   GET   /repos/{o}/{r}/git/ref/heads/{branch}       -> { object: { sha } }
 *   GET   /repos/{o}/{r}/git/commits/{sha}            -> { message, committer, tree: { sha }, parents }
 *   GET   /repos/{o}/{r}/git/trees/{sha}[?recursive=1] -> { tree: [...], truncated } (non-recursive = direct children + subtree shas)
 *   GET   /repos/{o}/{r}/git/blobs/{sha}              -> { content, encoding }
 *   GET   /repos/{o}/{r}/contents/{path}?ref={sha}    -> { sha, content, encoding }
 *   POST  /repos/{o}/{r}/git/blobs                    -> { sha }
 *   POST  /repos/{o}/{r}/git/trees                    -> { sha } (entry sha:null deletes; content writes a blob)
 *   POST  /repos/{o}/{r}/git/commits                  -> { sha }
 *   PATCH /repos/{o}/{r}/git/refs/heads/{branch}      -> 200 (422 non-fast-forward)
 *   POST  /repos/{o}/{r}/merges                       -> 201 {sha} / 204 / 409 / 405
 *   GET   /repos/{o}/{r}/pulls?state&base&head        -> [ { number, html_url } ]
 *   POST  /repos/{o}/{r}/pulls                        -> { number, html_url }
 *   GET   /repos/{o}/{r}/compare/{base}...{head}      -> { ahead_by, behind_by, merge_base_commit, files, commits } (branch or sha)
 *   GET   /repos/{o}/{r}/commits                      -> [ { sha } ] (default-branch head)
 *   POST  /repos/{o}/{r}/generate                     -> 201 new repo from this template (422 name taken)
 *   GET   /repos/{o}/{r}/collaborators                -> [ { login, role_name } ]
 *   GET   /repos/{o}/{r}/invitations                  -> [ { id, invitee, permissions } ]
 *   PUT   /repos/{o}/{r}/collaborators/{login}        -> 201 invited / 204 updated (404 for `missing-*`)
 *   DELETE /repos/{o}/{r}/collaborators/{login}       -> 204
 *   DELETE /repos/{o}/{r}/invitations/{id}            -> 204 / 404
 *
 * GitHub App endpoints (the git-provider account suite):
 *   GET   /user/installations                          -> { installations }
 *   GET   /user/installations/{id}/repositories        -> { repositories }
 *   POST  /app/installations/{id}/access_tokens        -> { token, expires_at }
 *   GET   /installation/repositories                   -> { repositories } (installation token)
 *
 * A minted token carries its own scope (`ghs-inst-{id}-all` or
 * `ghs-inst-{id}-ids-{a}.{b}`), and `/repos/{o}/{r}` answers 404 for a
 * repository outside it — the same wall GitHub puts up, so a test can prove
 * Studio never widens a partial grant. Any other Authorization value is taken
 * as an unrestricted legacy token, which is what the decofile suite sends.
 *
 * Test-only admin endpoints (no auth):
 *   GET  /health
 *   POST  /graphql                                    RepoCommits (commit history) only
 *   POST /__admin/repos                    seed a repo (see SeedRepoBody)
 *   GET  /__admin/repos/{o}/{r}            inspect refs/commits/files per branch
 *   POST /__admin/repos/{o}/{r}/config     { mergeMode } — flip merge behavior
 */

import { createHash } from "node:crypto";
import { sleep } from "@decocms/shared/std";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

/**
 * `merge` always succeeds; `blocked` always 405s (protected base). `conflict`
 * ARMS content-conflict detection — it 409s only when both sides changed the
 * same path since the merge base, so a merge that is genuinely clean still
 * goes through.
 */
type MergeMode = "merge" | "conflict" | "blocked";

interface CommitRecord {
  sha: string;
  treeSha: string;
  parents: string[];
  message: string;
  /** Committer date, as GitHub reports it. */
  date: string;
}

interface PullRecord {
  number: number;
  base: string;
  head: string;
  title: string;
  state: "open" | "closed";
  html_url: string;
}

interface StubRateLimit {
  status: 403 | 429;
  retryAfterSeconds?: number;
  resetAfterSeconds?: number;
}

interface RepoState {
  /** GitHub's numeric repository id, which is what a token scope names. */
  id: number;
  owner: string;
  name: string;
  defaultBranch: string;
  mergeMode: MergeMode;
  metadataReads: number;
  /** branch -> head commit sha */
  refs: Map<string, string>;
  commits: Map<string, CommitRecord>;
  /** Insertion-ordered commit shas, for log inspection. */
  commitLog: string[];
  /** treeSha -> (path -> blobSha) */
  trees: Map<string, Map<string, string>>;
  /** Synthetic subtree sha -> the root tree + path prefix it lists (minted on
   *  demand when a non-recursive listing descends into a subdirectory). */
  subtrees: Map<string, { rootSha: string; prefix: string }>;
  /** blobSha -> utf-8 content */
  blobs: Map<string, string>;
  pulls: PullRecord[];
  nextPullNumber: number;
  /** When set, recursive tree reads answer `truncated: true` (GitHub's
   *  100k-entry / 7MB cap) — arms the large-repo path in tests. */
  truncateRecursive: boolean;
  contentsReads: number;
  blobReads: number;
  rateLimit: StubRateLimit | null;
  /** login -> GitHub's `role_name` / write `permission` */
  collaborators: Map<string, string>;
  invitations: Array<{ id: number; login: string; permissions: string }>;
}

interface SeedRepoBody {
  owner: string;
  repo: string;
  /** Numeric id, for tests that pin it to an installation grant. */
  id?: number;
  defaultBranch?: string;
  /**
   * Per-branch file map (`path -> content`). The default branch becomes a root
   * commit; every other branch becomes ONE commit on top of the default head
   * (i.e. ahead-by-1). A branch entry WITHOUT a `files` key aliases the
   * default head instead (ahead-by-0) — handy for drift/status tests.
   */
  branches?: Record<string, { files?: Record<string, string> } | null>;
  mergeMode?: MergeMode;
  /** Make recursive tree reads return `truncated: true`, simulating a repo too
   *  large for GitHub's recursive listing. */
  truncateRecursive?: boolean;
  rateLimit?: StubRateLimit;
  /** login -> GitHub's `role_name` (e.g. `admin`) for people already on the repo. */
  collaborators?: Record<string, string>;
}

const repos = new Map<string, RepoState>();
let repoIdSequence = 1_000_000;
function nextRepoId(): number {
  return ++repoIdSequence;
}

/**
 * The repository ids an Authorization header may reach, or null for every one.
 *
 * Only tokens this stub minted carry a scope; anything else is treated as
 * unrestricted so the suites that send a static token are unaffected.
 */
function tokenScope(authorization: string | undefined): number[] | null {
  const scope = /^(?:Bearer|token) ghs-inst-\d+-ids-([\d.]+)$/i.exec(
    authorization ?? "",
  );
  return scope?.[1] ? scope[1].split(".").map(Number) : null;
}
let commitCounter = 0;

function sha1(input: string): string {
  return createHash("sha1").update(input).digest("hex");
}

function repoKey(owner: string, name: string): string {
  return `${owner}/${name}`;
}

/** Git's own blob id, so callers that hash content locally agree with the stub. */
function putBlob(repo: RepoState, content: string): string {
  const bytes = Buffer.from(content, "utf-8");
  const sha = createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
  repo.blobs.set(sha, content);
  return sha;
}

function putTree(repo: RepoState, files: Map<string, string>): string {
  const serialized = JSON.stringify([...files.entries()].sort());
  const sha = sha1(`tree:${serialized}`);
  repo.trees.set(sha, new Map(files));
  return sha;
}

function putCommit(
  repo: RepoState,
  treeSha: string,
  parents: string[],
  message: string,
  date = new Date().toISOString(),
): string {
  // The counter keeps same-(tree,parents,message) commits distinct — this is
  // fixture code, not git; determinism-per-run is all the tests need.
  const sha = sha1(
    `commit:${treeSha}:${parents.join(",")}:${message}:${commitCounter++}`,
  );
  repo.commits.set(sha, { sha, treeSha, parents, message, date });
  repo.commitLog.push(sha);
  return sha;
}

/** All commit shas reachable from `sha` (inclusive) via parent edges. */
function reachableFrom(repo: RepoState, sha: string): Set<string> {
  const seen = new Set<string>();
  const stack = [sha];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    const commit = repo.commits.get(current);
    if (commit) stack.push(...commit.parents);
  }
  return seen;
}

function isAncestor(
  repo: RepoState,
  ancestor: string,
  descendant: string,
): boolean {
  return reachableFrom(repo, descendant).has(ancestor);
}

function treeOfCommit(repo: RepoState, commitSha: string): Map<string, string> {
  const commit = repo.commits.get(commitSha);
  const tree = commit ? repo.trees.get(commit.treeSha) : undefined;
  return tree ?? new Map();
}

function filesAtCommit(
  repo: RepoState,
  commitSha: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, blobSha] of treeOfCommit(repo, commitSha)) {
    out[path] = repo.blobs.get(blobSha) ?? "";
  }
  return out;
}

/**
 * True when some path was changed on BOTH sides since the merge base, to
 * different content — i.e. a real content conflict rather than a clean merge.
 */
function diverges(
  targetFiles: Map<string, string>,
  headFiles: Map<string, string>,
  baseFiles: Map<string, string>,
): boolean {
  for (const path of new Set([...headFiles.keys(), ...targetFiles.keys()])) {
    const at = baseFiles.get(path);
    const inHead = headFiles.get(path);
    const inTarget = targetFiles.get(path);
    if (inHead !== at && inTarget !== at && inHead !== inTarget) return true;
  }
  return false;
}

/**
 * Most-recent common ancestor of two heads: a common commit no OTHER common
 * commit descends from. Repos here are tiny linear seeds, so brute force wins.
 */
function mergeBaseOf(repo: RepoState, a: string, b: string): string | null {
  const ra = reachableFrom(repo, a);
  const common = [...reachableFrom(repo, b)].filter((sha) => ra.has(sha));
  return (
    common.find(
      (c) => !common.some((d) => d !== c && isAncestor(repo, c, d)),
    ) ?? null
  );
}

function seedRepo(body: SeedRepoBody): RepoState {
  const defaultBranch = body.defaultBranch ?? "main";
  const repo: RepoState = {
    id: body.id ?? nextRepoId(),
    owner: body.owner,
    name: body.repo,
    defaultBranch,
    mergeMode: body.mergeMode ?? "merge",
    metadataReads: 0,
    refs: new Map(),
    commits: new Map(),
    commitLog: [],
    trees: new Map(),
    subtrees: new Map(),
    blobs: new Map(),
    pulls: [],
    nextPullNumber: 1,
    truncateRecursive: body.truncateRecursive ?? false,
    contentsReads: 0,
    blobReads: 0,
    rateLimit: body.rateLimit ?? null,
    collaborators: new Map(Object.entries(body.collaborators ?? {})),
    invitations: [],
  };

  const branches = body.branches ?? {};
  const defaultFiles = branches[defaultBranch]?.files ?? {};
  const defaultTree = putTree(
    repo,
    new Map(
      Object.entries(defaultFiles).map(([path, content]) => [
        path,
        putBlob(repo, content),
      ]),
    ),
  );
  // Seeds stand for existing history, committed long before the test.
  const seedDate = new Date(0).toISOString();
  const defaultHead = putCommit(
    repo,
    defaultTree,
    [],
    `seed ${defaultBranch}`,
    seedDate,
  );
  repo.refs.set(defaultBranch, defaultHead);

  for (const [branch, spec] of Object.entries(branches)) {
    if (branch === defaultBranch) continue;
    if (!spec || spec.files === undefined) {
      repo.refs.set(branch, defaultHead); // alias: same head, zero drift
      continue;
    }
    const tree = putTree(
      repo,
      new Map(
        Object.entries(spec.files).map(([path, content]) => [
          path,
          putBlob(repo, content),
        ]),
      ),
    );
    repo.refs.set(
      branch,
      putCommit(repo, tree, [defaultHead], `seed ${branch}`, seedDate),
    );
  }
  repos.set(repoKey(body.owner, body.repo), repo);
  return repo;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * GraphQL, for the one query a spec needs: a ref's commit history (the
 * insights client's `RepoCommits`), first-parent from the ref's head. Any
 * other query answers a GraphQL error.
 */
async function handleGraphql(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = JSON.parse(await readBody(req)) as {
    query?: string;
    variables?: Record<string, unknown>;
  };
  const vars = body.variables ?? {};
  const repo = repos.get(repoKey(String(vars.owner), String(vars.name)));
  if (!body.query?.includes("query RepoCommits") || !repo) {
    json(res, 200, { errors: [{ message: "unsupported by the stub" }] });
    return;
  }
  const ref = typeof vars.ref === "string" ? vars.ref : repo.defaultBranch;
  const shas: string[] = [];
  for (
    let sha = repo.refs.get(ref);
    sha !== undefined;
    sha = repo.commits.get(sha)?.parents[0]
  ) {
    shas.push(sha);
  }
  const start = typeof vars.after === "string" ? Number(vars.after) : 0;
  const limit = Number(vars.limit ?? 50);
  const page = shas.slice(start, start + limit);
  const target = {
    history: {
      pageInfo: {
        hasNextPage: start + page.length < shas.length,
        endCursor: String(start + page.length),
      },
      nodes: page.map((oid) => ({
        oid,
        committedDate: new Date().toISOString(),
        messageHeadline: (repo.commits.get(oid)?.message ?? "").split("\n")[0],
        messageBody: (repo.commits.get(oid)?.message ?? "")
          .split("\n")
          .slice(1)
          .join("\n")
          .trim(),
        author: { name: "e2e", email: null, user: null },
      })),
    },
  };
  json(res, 200, {
    data: {
      repository:
        typeof vars.ref === "string"
          ? { ref: { target } }
          : { defaultBranchRef: { target } },
    },
  });
}

function json(res: ServerResponse, status: number, body?: unknown): void {
  if (status === 204) {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body ?? {}));
}

function notFound(res: ServerResponse): void {
  json(res, 404, { message: "Not Found" });
}

/** Decoded path segments; branch names may span several (slashes preserved). */
function segmentsOf(pathname: string): string[] {
  return pathname
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => decodeURIComponent(s));
}

async function handleAdmin(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const segments = segmentsOf(url.pathname);
  // POST /__admin/repos
  if (
    req.method === "POST" &&
    segments.length === 2 &&
    segments[1] === "repos"
  ) {
    const body = JSON.parse((await readBody(req)) || "{}") as SeedRepoBody;
    if (!body.owner || !body.repo) {
      json(res, 400, { message: "owner and repo are required" });
      return;
    }
    const repo = seedRepo(body);
    json(res, 200, {
      owner: repo.owner,
      repo: repo.name,
      defaultBranch: repo.defaultBranch,
      refs: Object.fromEntries(repo.refs),
    });
    return;
  }

  // /__admin/repos/{owner}/{repo}[/config]
  const owner = segments[2];
  const name = segments[3];
  const repo = owner && name ? repos.get(repoKey(owner, name)) : undefined;
  if (!repo) {
    notFound(res);
    return;
  }

  if (req.method === "POST" && segments[4] === "config") {
    const body = JSON.parse((await readBody(req)) || "{}") as {
      mergeMode?: MergeMode;
    };
    if (body.mergeMode) repo.mergeMode = body.mergeMode;
    json(res, 200, { mergeMode: repo.mergeMode });
    return;
  }

  if (req.method === "GET" && segments.length === 4) {
    json(res, 200, {
      defaultBranch: repo.defaultBranch,
      mergeMode: repo.mergeMode,
      metadataReads: repo.metadataReads,
      contentsReads: repo.contentsReads,
      blobReads: repo.blobReads,
      refs: Object.fromEntries(repo.refs),
      commits: repo.commitLog.map((sha) => {
        const c = repo.commits.get(sha);
        return { sha, message: c?.message ?? "", parents: c?.parents ?? [] };
      }),
      branches: Object.fromEntries(
        [...repo.refs.entries()].map(([branch, sha]) => [
          branch,
          { headSha: sha, files: filesAtCommit(repo, sha) },
        ]),
      ),
    });
    return;
  }

  notFound(res);
}

async function handleRepos(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (!req.headers.authorization) {
    json(res, 401, { message: "Requires authentication" });
    return;
  }

  const segments = segmentsOf(url.pathname);
  const owner = segments[1];
  const name = segments[2];
  const repo = owner && name ? repos.get(repoKey(owner, name)) : undefined;
  const scope = tokenScope(req.headers.authorization);
  // Out of scope reads as absent, exactly as it does on github.com.
  if (!repo || (scope && !scope.includes(repo.id))) {
    notFound(res);
    return;
  }
  if (repo.rateLimit) {
    const { status, retryAfterSeconds, resetAfterSeconds } = repo.rateLimit;
    res.setHeader("x-ratelimit-remaining", "0");
    if (retryAfterSeconds !== undefined) {
      res.setHeader("retry-after", String(retryAfterSeconds));
    }
    if (resetAfterSeconds !== undefined) {
      res.setHeader(
        "x-ratelimit-reset",
        String(Math.floor(Date.now() / 1000) + resetAfterSeconds),
      );
    }
    json(res, status, { message: "API rate limit exceeded" });
    return;
  }
  const rest = segments.slice(3);

  // GET /repos/{o}/{r}
  if (req.method === "GET" && rest.length === 0) {
    repo.metadataReads++;
    json(res, 200, {
      id: repo.id,
      name: repo.name,
      full_name: repoKey(repo.owner, repo.name),
      private: true,
      html_url: `https://github.com/${repoKey(repo.owner, repo.name)}`,
      default_branch: repo.defaultBranch,
      owner: { login: repo.owner },
    });
    return;
  }

  // GET /repos/{o}/{r}/collaborators — one page holds everything the suite seeds.
  if (
    req.method === "GET" &&
    rest.length === 1 &&
    rest[0] === "collaborators"
  ) {
    json(
      res,
      200,
      [...repo.collaborators].map(([login, role_name]) => ({
        login,
        avatar_url: null,
        role_name,
      })),
    );
    return;
  }

  // GET /repos/{o}/{r}/invitations
  if (req.method === "GET" && rest.length === 1 && rest[0] === "invitations") {
    json(
      res,
      200,
      repo.invitations.map((invitation) => ({
        id: invitation.id,
        invitee: { login: invitation.login, avatar_url: null },
        permissions: invitation.permissions,
      })),
    );
    return;
  }

  // PUT|DELETE /repos/{o}/{r}/collaborators/{login}; `missing-*` logins do not exist.
  if (rest.length === 2 && rest[0] === "collaborators") {
    const login = rest[1]!;
    if (login.startsWith("missing-")) {
      notFound(res);
      return;
    }
    if (req.method === "PUT") {
      const { permission = "push" } = JSON.parse(
        (await readBody(req)) || "{}",
      ) as { permission?: string };
      if (repo.collaborators.has(login)) {
        repo.collaborators.set(login, permission);
        json(res, 204);
        return;
      }
      repo.invitations = repo.invitations.filter((i) => i.login !== login);
      repo.invitations.push({
        id: nextRepoId(),
        login,
        permissions: permission,
      });
      json(res, 201, {});
      return;
    }
    if (req.method === "DELETE") {
      repo.collaborators.delete(login);
      json(res, 204);
      return;
    }
  }

  // DELETE /repos/{o}/{r}/invitations/{id}
  if (
    req.method === "DELETE" &&
    rest.length === 2 &&
    rest[0] === "invitations"
  ) {
    const before = repo.invitations.length;
    repo.invitations = repo.invitations.filter(
      (invitation) => invitation.id !== Number(rest[1]),
    );
    if (repo.invitations.length === before) notFound(res);
    else json(res, 204);
    return;
  }

  // POST /repos/{o}/{r}/generate — a repo-scoped token already 404'd above.
  if (req.method === "POST" && rest.length === 1 && rest[0] === "generate") {
    const body = JSON.parse((await readBody(req)) || "{}") as {
      owner?: string;
      name?: string;
      private?: boolean;
    };
    if (!body.owner || !body.name) {
      json(res, 422, { message: "owner and name are required" });
      return;
    }
    if (repos.has(repoKey(body.owner, body.name))) {
      json(res, 422, {
        message: "Could not clone: Name already exists on this account",
      });
      return;
    }
    const head = repo.refs.get(repo.defaultBranch);
    const created = seedRepo({
      owner: body.owner,
      repo: body.name,
      branches: {
        main: { files: head ? filesAtCommit(repo, head) : {} },
      },
    });
    json(res, 201, {
      id: created.id,
      name: created.name,
      full_name: repoKey(created.owner, created.name),
      private: body.private ?? false,
      html_url: `https://github.com/${repoKey(created.owner, created.name)}`,
      default_branch: created.defaultBranch,
      owner: { login: created.owner },
    });
    return;
  }

  // GET /repos/{o}/{r}/commits
  if (req.method === "GET" && rest.length === 1 && rest[0] === "commits") {
    const head = repo.refs.get(repo.defaultBranch);
    json(res, 200, head ? [{ sha: head }] : []);
    return;
  }

  // GET /repos/{o}/{r}/branches/{branch...}
  if (req.method === "GET" && rest[0] === "branches" && rest.length >= 2) {
    const branch = rest.slice(1).join("/");
    const sha = repo.refs.get(branch);
    if (!sha) {
      notFound(res);
      return;
    }
    json(res, 200, { name: branch, commit: { sha } });
    return;
  }

  // GET /repos/{o}/{r}/git/ref/heads/{branch...}
  if (
    req.method === "GET" &&
    rest[0] === "git" &&
    rest[1] === "ref" &&
    rest[2] === "heads"
  ) {
    const branch = rest.slice(3).join("/");
    const sha = repo.refs.get(branch);
    if (!sha) {
      notFound(res);
      return;
    }
    json(res, 200, {
      ref: `refs/heads/${branch}`,
      object: { type: "commit", sha },
    });
    return;
  }

  // GET /repos/{o}/{r}/git/commits/{sha}
  if (
    req.method === "GET" &&
    rest[0] === "git" &&
    rest[1] === "commits" &&
    rest.length === 3
  ) {
    const commit = rest[2] ? repo.commits.get(rest[2]) : undefined;
    if (!commit) {
      notFound(res);
      return;
    }
    json(res, 200, {
      sha: commit.sha,
      message: commit.message,
      committer: { date: commit.date },
      tree: { sha: commit.treeSha },
      parents: commit.parents.map((sha) => ({ sha })),
    });
    return;
  }

  // GET /repos/{o}/{r}/git/trees/{sha}[?recursive=1]
  if (
    req.method === "GET" &&
    rest[0] === "git" &&
    rest[1] === "trees" &&
    rest.length === 3
  ) {
    const treeSha = rest[2];
    // A tree sha is a real root tree, or a synthetic subtree sha (see below).
    const sub = treeSha ? repo.subtrees.get(treeSha) : undefined;
    const rootSha = sub ? sub.rootSha : treeSha;
    const prefix = sub ? sub.prefix : "";
    const flat = rootSha ? repo.trees.get(rootSha) : undefined;
    if (!treeSha || !rootSha || !flat) {
      notFound(res);
      return;
    }
    // GitHub returns blob byte size; the decofile cold read pre-validates on it.
    const blobSize = (blobSha: string): number =>
      Buffer.byteLength(repo.blobs.get(blobSha) ?? "", "utf8");
    if (url.searchParams.get("recursive") === "1") {
      // truncateRecursive arms GitHub's cap; recursive only hits a root tree.
      if (repo.truncateRecursive) {
        json(res, 200, { sha: treeSha, truncated: true, tree: [] });
        return;
      }
      json(res, 200, {
        sha: treeSha,
        truncated: false,
        tree: [...flat.entries()].map(([path, blobSha]) => ({
          path,
          mode: "100644",
          type: "blob",
          sha: blobSha,
          size: blobSize(blobSha),
        })),
      });
      return;
    }
    // Non-recursive: DIRECT children under `prefix`; a subdir becomes a `tree`.
    const blobEntries: Array<Record<string, unknown>> = [];
    const subdirs = new Set<string>();
    for (const [path, blobSha] of flat) {
      if (!path.startsWith(prefix)) continue;
      const rel = path.slice(prefix.length);
      const slash = rel.indexOf("/");
      if (slash === -1) {
        blobEntries.push({
          path: rel,
          mode: "100644",
          type: "blob",
          sha: blobSha,
          size: blobSize(blobSha),
        });
      } else {
        subdirs.add(rel.slice(0, slash));
      }
    }
    // Register each subtree sha so a follow-up GET can list that directory.
    const treeEntries = [...subdirs].map((name) => {
      const childPrefix = `${prefix}${name}/`;
      const childSha = sha1(`subtree:${rootSha}:${childPrefix}`);
      repo.subtrees.set(childSha, { rootSha, prefix: childPrefix });
      return { path: name, mode: "040000", type: "tree", sha: childSha };
    });
    json(res, 200, {
      sha: treeSha,
      truncated: false,
      tree: [...blobEntries, ...treeEntries],
    });
    return;
  }

  // GET /repos/{o}/{r}/contents/{path}?ref={sha|branch}
  if (req.method === "GET" && rest[0] === "contents" && rest.length > 1) {
    repo.contentsReads++;
    const filePath = rest.slice(1).join("/");
    const ref = url.searchParams.get("ref") ?? repo.defaultBranch;
    const commitSha = repo.refs.get(ref) ?? ref;
    const blobSha = treeOfCommit(repo, commitSha).get(filePath);
    const content = blobSha ? repo.blobs.get(blobSha) : undefined;
    if (content === undefined) {
      notFound(res);
      return;
    }
    json(res, 200, {
      type: "file",
      path: filePath,
      sha: blobSha,
      size: Buffer.byteLength(content, "utf8"),
      content:
        Buffer.byteLength(content, "utf8") > 1024 * 1024
          ? ""
          : Buffer.from(content, "utf-8").toString("base64"),
      encoding:
        Buffer.byteLength(content, "utf8") > 1024 * 1024 ? "none" : "base64",
    });
    return;
  }

  // GET /repos/{o}/{r}/git/blobs/{sha}
  if (
    req.method === "GET" &&
    rest[0] === "git" &&
    rest[1] === "blobs" &&
    rest.length === 3
  ) {
    repo.blobReads++;
    const content = rest[2] ? repo.blobs.get(rest[2]) : undefined;
    if (content === undefined) {
      notFound(res);
      return;
    }
    json(res, 200, {
      sha: rest[2],
      content: Buffer.from(content, "utf-8").toString("base64"),
      encoding: "base64",
    });
    return;
  }

  // POST /repos/{o}/{r}/git/blobs
  if (
    req.method === "POST" &&
    rest[0] === "git" &&
    rest[1] === "blobs" &&
    rest.length === 2
  ) {
    const body = JSON.parse((await readBody(req)) || "{}") as {
      content?: string;
      encoding?: string;
    };
    if (typeof body.content !== "string" || body.encoding !== "utf-8") {
      json(res, 422, { message: "content (utf-8) is required" });
      return;
    }
    json(res, 201, { sha: putBlob(repo, body.content) });
    return;
  }

  // POST /repos/{o}/{r}/git/trees
  if (
    req.method === "POST" &&
    rest[0] === "git" &&
    rest[1] === "trees" &&
    rest.length === 2
  ) {
    const body = JSON.parse((await readBody(req)) || "{}") as {
      base_tree?: string;
      tree?: Array<{ path: string; sha?: string | null; content?: string }>;
    };
    const base = body.base_tree
      ? repo.trees.get(body.base_tree)
      : new Map<string, string>();
    if (!base) {
      notFound(res);
      return;
    }
    const files = new Map(base);
    for (const entry of body.tree ?? []) {
      // As GitHub: an entry's `content` writes its blob in the same call.
      if (typeof entry.content === "string") {
        files.set(entry.path, putBlob(repo, entry.content));
        continue;
      }
      if (entry.sha === null) {
        files.delete(entry.path);
        continue;
      }
      if (typeof entry.sha !== "string") {
        json(res, 422, {
          message: `${entry.path}: sha or content is required`,
        });
        return;
      }
      if (!repo.blobs.has(entry.sha)) {
        json(res, 404, { message: `blob ${entry.sha} not found` });
        return;
      }
      files.set(entry.path, entry.sha);
    }
    json(res, 201, { sha: putTree(repo, files) });
    return;
  }

  // POST /repos/{o}/{r}/git/commits
  if (
    req.method === "POST" &&
    rest[0] === "git" &&
    rest[1] === "commits" &&
    rest.length === 2
  ) {
    const body = JSON.parse((await readBody(req)) || "{}") as {
      message?: string;
      tree?: string;
      parents?: string[];
    };
    if (!body.tree || !repo.trees.has(body.tree)) {
      json(res, 404, { message: "tree not found" });
      return;
    }
    for (const parent of body.parents ?? []) {
      if (!repo.commits.has(parent)) {
        json(res, 404, { message: `parent ${parent} not found` });
        return;
      }
    }
    json(res, 201, {
      sha: putCommit(repo, body.tree, body.parents ?? [], body.message ?? ""),
    });
    return;
  }

  // POST /repos/{o}/{r}/git/refs — create a branch (422 if it exists)
  if (
    req.method === "POST" &&
    rest[0] === "git" &&
    rest[1] === "refs" &&
    rest.length === 2
  ) {
    const body = JSON.parse((await readBody(req)) || "{}") as {
      ref?: string;
      sha?: string;
    };
    const branch = body.ref?.replace(/^refs\/heads\//, "");
    if (!branch || !body.sha || !repo.commits.has(body.sha)) {
      json(res, 422, { message: "Reference update failed" });
      return;
    }
    if (repo.refs.has(branch)) {
      json(res, 422, { message: "Reference already exists" });
      return;
    }
    repo.refs.set(branch, body.sha);
    json(res, 201, {
      ref: `refs/heads/${branch}`,
      object: { type: "commit", sha: body.sha },
    });
    return;
  }

  // PATCH /repos/{o}/{r}/git/refs/heads/{branch...}
  if (
    req.method === "PATCH" &&
    rest[0] === "git" &&
    rest[1] === "refs" &&
    rest[2] === "heads"
  ) {
    const branch = rest.slice(3).join("/");
    const current = repo.refs.get(branch);
    const body = JSON.parse((await readBody(req)) || "{}") as {
      sha?: string;
      force?: boolean;
    };
    if (!current || !body.sha || !repo.commits.has(body.sha)) {
      json(res, 422, { message: "Reference does not exist" });
      return;
    }
    if (
      !body.force &&
      body.sha !== current &&
      !isAncestor(repo, current, body.sha)
    ) {
      json(res, 422, { message: "Update is not a fast forward" });
      return;
    }
    repo.refs.set(branch, body.sha);
    json(res, 200, {
      ref: `refs/heads/${branch}`,
      object: { type: "commit", sha: body.sha },
    });
    return;
  }

  // POST /repos/{o}/{r}/merges
  if (req.method === "POST" && rest[0] === "merges" && rest.length === 1) {
    const body = JSON.parse((await readBody(req)) || "{}") as {
      base?: string;
      head?: string;
      commit_message?: string;
    };
    const baseSha = body.base ? repo.refs.get(body.base) : undefined;
    const headSha = body.head ? repo.refs.get(body.head) : undefined;
    if (!baseSha || !headSha) {
      notFound(res);
      return;
    }
    if (isAncestor(repo, headSha, baseSha)) {
      json(res, 204); // base already contains head
      return;
    }
    const mergeBase = mergeBaseOf(repo, baseSha, headSha);
    const merged = new Map(treeOfCommit(repo, baseSha));
    const headFiles = treeOfCommit(repo, headSha);
    const baseFiles = mergeBase
      ? treeOfCommit(repo, mergeBase)
      : new Map<string, string>();
    // `conflict` ARMS detection rather than forcing it — see `mergeMode`.
    if (
      repo.mergeMode === "conflict" &&
      diverges(merged, headFiles, baseFiles)
    ) {
      json(res, 409, { message: "Merge conflict" });
      return;
    }
    if (repo.mergeMode === "blocked") {
      json(res, 405, { message: "Base branch is protected" });
      return;
    }
    for (const path of new Set([...headFiles.keys(), ...baseFiles.keys()])) {
      const inHead = headFiles.get(path);
      if (inHead === baseFiles.get(path)) continue; // unchanged on head
      if (inHead === undefined) merged.delete(path);
      else merged.set(path, inHead);
    }
    const mergeSha = putCommit(
      repo,
      putTree(repo, merged),
      [baseSha, headSha],
      body.commit_message ?? `Merge ${body.head} into ${body.base}`,
    );
    repo.refs.set(body.base as string, mergeSha);
    json(res, 201, { sha: mergeSha, merged: true });
    return;
  }

  // GET /repos/{o}/{r}/pulls
  if (req.method === "GET" && rest[0] === "pulls" && rest.length === 1) {
    const state = url.searchParams.get("state");
    const base = url.searchParams.get("base");
    const head = url.searchParams.get("head"); // "owner:branch"
    const matches = repo.pulls.filter(
      (pr) =>
        (!state || pr.state === state) &&
        (!base || pr.base === base) &&
        (!head || `${repo.owner}:${pr.head}` === head),
    );
    json(
      res,
      200,
      matches.map((pr) => ({ number: pr.number, html_url: pr.html_url })),
    );
    return;
  }

  // POST /repos/{o}/{r}/pulls
  if (req.method === "POST" && rest[0] === "pulls" && rest.length === 1) {
    const body = JSON.parse((await readBody(req)) || "{}") as {
      base?: string;
      head?: string;
      title?: string;
    };
    if (!body.base || !body.head) {
      json(res, 422, { message: "base and head are required" });
      return;
    }
    const pull: PullRecord = {
      number: repo.nextPullNumber++,
      base: body.base,
      head: body.head,
      title: body.title ?? "",
      state: "open",
      html_url: `https://github.example/${repo.owner}/${repo.name}/pull/${repo.nextPullNumber - 1}`,
    };
    repo.pulls.push(pull);
    json(res, 201, { number: pull.number, html_url: pull.html_url });
    return;
  }

  // GET /repos/{o}/{r}/compare/{base}...{head}
  if (req.method === "GET" && rest[0] === "compare") {
    // Re-derive from the RAW pathname: branch segments are encoded and may
    // contain "/", so split on the literal "..." before decoding each side.
    const rawSpec = url.pathname.split("/compare/")[1] ?? "";
    const [rawBase, rawHead] = rawSpec.split("...");
    const decodePath = (raw: string | undefined): string =>
      (raw ?? "").split("/").map(decodeURIComponent).join("/");
    // A side is a branch or, as on real GitHub, a commit sha.
    const resolve = (raw: string | undefined): string | undefined => {
      const name = decodePath(raw);
      return repo.refs.get(name) ?? (repo.commits.has(name) ? name : undefined);
    };
    const baseSha = resolve(rawBase);
    const headSha = resolve(rawHead);
    if (!baseSha || !headSha) {
      notFound(res);
      return;
    }
    const baseReach = reachableFrom(repo, baseSha);
    const headReach = reachableFrom(repo, headSha);
    const ahead = [...headReach].filter((sha) => !baseReach.has(sha));
    const mergeBase = mergeBaseOf(repo, baseSha, headSha);
    if (!mergeBase) {
      // Unrelated histories: real GitHub 404s rather than inventing a base.
      notFound(res);
      return;
    }
    // Three-dot set; the stub never renames, so `previous_filename` is absent.
    const mergeBaseFiles = treeOfCommit(repo, mergeBase);
    const headFiles = treeOfCommit(repo, headSha);
    const files: Array<{ filename: string; status: string; sha: string }> = [];
    for (const path of new Set([
      ...mergeBaseFiles.keys(),
      ...headFiles.keys(),
    ])) {
      const before = mergeBaseFiles.get(path);
      const after = headFiles.get(path);
      if (before === after) continue;
      if (after === undefined) {
        files.push({
          filename: path,
          status: "removed",
          sha: before as string,
        });
      } else {
        files.push({
          filename: path,
          status: before === undefined ? "added" : "modified",
          sha: after,
        });
      }
    }
    json(res, 200, {
      ahead_by: ahead.length,
      behind_by: [...baseReach].filter((sha) => !headReach.has(sha)).length,
      merge_base_commit: { sha: mergeBase },
      files,
      commits: repo.commitLog
        .filter((sha) => ahead.includes(sha))
        .map((sha) => ({
          sha,
          commit: { message: repo.commits.get(sha)?.message ?? "" },
        })),
    });
    return;
  }

  notFound(res);
}

interface UserInstallation {
  id: number;
  account: {
    id: number;
    login: string;
    avatar_url: string | null;
    type: "Organization" | "User";
  };
  /**
   * What `GET /user/installations/{id}/repositories` answers for this user.
   * `admin` is GitHub's "can this person install the App here" signal.
   */
  repositories?: Array<{
    id: number;
    full_name?: string;
    permissions?: { admin?: boolean };
  }>;
}

export function createGithubStubServer(): Server {
  const userRequests = new Map<
    string,
    { paths: string[]; active: number; peak: number }
  >();
  const users = new Map<
    string,
    {
      installations: UserInstallation[];
      user: { id: number; login: string };
      identityStatus?: number;
      repositoryDelayMs?: number;
      repositories?: Array<{
        id: number;
        full_name: string;
        private: boolean;
        html_url: string;
        default_branch: string;
      }>;
    }
  >();
  const codes = new Map<string, string>();
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const dispatch = async (): Promise<void> => {
      const userToken =
        req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      if (
        req.method === "GET" &&
        url.pathname === "/__admin/github-user-requests"
      ) {
        json(
          res,
          200,
          userRequests.get(userToken) ?? { paths: [], active: 0, peak: 0 },
        );
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/user")) {
        let requests = userRequests.get(userToken);
        if (!requests) {
          requests = { paths: [], active: 0, peak: 0 };
          userRequests.set(userToken, requests);
        }
        requests.paths.push(url.pathname + url.search);
        if (/^\/user\/installations\/\d+\/repositories$/.test(url.pathname)) {
          requests.active++;
          requests.peak = Math.max(requests.peak, requests.active);
          await sleep(users.get(userToken)?.repositoryDelayMs ?? 0);
          requests.active--;
        }
      }
      if (req.method === "GET" && url.pathname === "/health") {
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/__admin/github-users") {
        const body = JSON.parse(await readBody(req)) as {
          token: string;
          installations: UserInstallation[];
          user: { id: number; login: string };
          identityStatus?: number;
          repositoryDelayMs?: number;
          repositories?: Array<{
            id: number;
            full_name: string;
            private: boolean;
            html_url: string;
            default_branch: string;
          }>;
        };
        users.set(body.token, body);
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/__admin/github-codes") {
        const body = JSON.parse(await readBody(req)) as {
          code: string;
          token: string;
        };
        codes.set(body.code, body.token);
        json(res, 200, { ok: true });
        return;
      }
      if (
        req.method === "POST" &&
        url.pathname === "/login/oauth/access_token"
      ) {
        const body = JSON.parse(await readBody(req)) as { code: string };
        const token = codes.get(body.code);
        codes.delete(body.code);
        json(
          res,
          200,
          token
            ? { access_token: token, token_type: "bearer", expires_in: 28800 }
            : { error: "bad_verification_code" },
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/user/repos") {
        const user = users.get(userToken);
        if (!user) {
          json(res, 401, { message: "Bad credentials" });
          return;
        }
        const page = Number(url.searchParams.get("page") ?? 1);
        const perPage = Number(url.searchParams.get("per_page") ?? 30);
        json(
          res,
          200,
          (user.repositories ?? []).slice((page - 1) * perPage, page * perPage),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/user") {
        const user = users.get(userToken);
        if (!user) {
          json(res, 401, { message: "Bad credentials" });
          return;
        }
        json(
          res,
          user.identityStatus ?? 200,
          user.identityStatus ? { message: "Denied" } : user.user,
        );
        return;
      }
      const installationRepositories =
        /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname);
      if (
        req.method === "GET" &&
        (url.pathname === "/user/installations" || installationRepositories)
      ) {
        const installations = users.get(
          req.headers.authorization?.replace(/^Bearer /, "") ?? "",
        )?.installations;
        if (!installations) {
          json(res, 401, { message: "Bad credentials" });
          return;
        }
        const page = Number(url.searchParams.get("page") ?? 1);
        const perPage = Number(url.searchParams.get("per_page") ?? 100);
        const slice = <T>(items: T[]) =>
          items.slice((page - 1) * perPage, page * perPage);
        if (url.pathname === "/user/installations") {
          json(res, 200, {
            installations: slice(installations),
            total_count: installations.length,
          });
          return;
        }
        const id = Number(installationRepositories?.[1]);
        const installation = installations.find((item) => item.id === id);
        if (!installation) {
          notFound(res);
          return;
        }
        const repositories = installation.repositories ?? [];
        json(res, 200, {
          repositories: slice(repositories),
          total_count: repositories.length,
        });
        return;
      }
      if (
        req.method === "POST" &&
        /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)
      ) {
        const installationId = url.pathname.split("/")[3];
        const body = JSON.parse((await readBody(req)) || "{}") as {
          repository_ids?: number[];
          permissions?: Record<string, string>;
        };
        // The scope travels in the token, so a later read can be judged by it.
        const scope = body.repository_ids?.length
          ? `ids-${body.repository_ids.join(".")}`
          : "all";
        json(res, 201, {
          token: `ghs-inst-${installationId}-${scope}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: body.permissions ?? {},
        });
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/installation/repositories"
      ) {
        // The installation token minted above names its installation and scope.
        const [, installationId, scope] =
          /^ghs-inst-(\d+)-(.+)$/.exec(userToken) ?? [];
        const installation = [...users.values()]
          .flatMap((user) => user.installations)
          .find((item) => String(item.id) === installationId);
        if (!installation) {
          json(res, 401, { message: "Bad credentials" });
          return;
        }
        const granted =
          scope === "all"
            ? null
            : (scope?.slice(4).split(".").map(Number) ?? []);
        const repositories = (installation.repositories ?? [])
          .filter((repo) => !granted || granted.includes(repo.id))
          .map((repo) => {
            const fullName =
              repo.full_name ?? `${installation.account.login}/repo-${repo.id}`;
            return {
              id: repo.id,
              full_name: fullName,
              private: false,
              default_branch: "main",
              html_url: `https://github.com/${fullName}`,
            };
          });
        json(res, 200, {
          repositories,
          total_count: repositories.length,
        });
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname.startsWith("/app/installations/")
      ) {
        const id = Number(url.pathname.split("/").at(-1));
        const installation = [...users.values()]
          .flatMap((user) => user.installations)
          .find((item) => item.id === id);
        if (installation) json(res, 200, installation);
        else notFound(res);
        return;
      }
      if (url.pathname.startsWith("/__admin/")) {
        await handleAdmin(req, res, url);
        return;
      }
      if (url.pathname.startsWith("/repos/")) {
        await handleRepos(req, res, url);
        return;
      }
      if (req.method === "POST" && url.pathname === "/graphql") {
        await handleGraphql(req, res);
        return;
      }
      notFound(res);
    };
    dispatch().catch((error) => {
      json(res, 500, {
        message: error instanceof Error ? error.message : "stub failure",
      });
    });
  });
}
