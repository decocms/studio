#!/usr/bin/env bun
/**
 * Runs every `*.integration.test.ts` under apps/api and packages of the
 * current directory, one `bun test` process per file, several files at once.
 *
 * Isolation: each worker gets its own database, cloned from the already
 * migrated `DATABASE_URL` database (`CREATE DATABASE … TEMPLATE …`), and every
 * file it runs gets `DATABASE_URL` pointed at that clone. A worker runs one
 * file at a time, so within a worker the files see the same sequential world
 * they always did; across workers nothing in Postgres is shared except
 * cluster-wide objects (roles, other databases), which tests name uniquely.
 * Everything that picks a database reads `DATABASE_URL` (test-db-pg.ts and the
 * DBOS system database alike), so no test needs to know about workers.
 *
 * Used by the storage-integration and rollback-compat CI jobs. Locally, with
 * Postgres up and migrated:
 *
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres \
 *     bun scripts/run-integration-tests.ts --jobs 2
 *
 * Options:
 *   --jobs N         files run in parallel (default: $INTEGRATION_JOBS or 4)
 *   --retries N      re-run a failing file up to N times (default 0)
 *   --exclude PATH   skip files under this path prefix (repeatable)
 */

import { SQL } from "bun";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    jobs: { type: "string", default: process.env.INTEGRATION_JOBS ?? "4" },
    retries: { type: "string", default: "0" },
    exclude: { type: "string", multiple: true, default: [] },
  },
});

const jobs = Number.parseInt(values.jobs, 10);
const retries = Number.parseInt(values.retries, 10);
if (!(jobs >= 1) || !(retries >= 0)) {
  console.error("--jobs must be >= 1 and --retries >= 0");
  process.exit(2);
}

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl) {
  console.error("DATABASE_URL must point at the migrated test database");
  process.exit(2);
}

const inCI = process.env.GITHUB_ACTIONS === "true";

async function findFiles(): Promise<string[]> {
  const glob = new Bun.Glob("{apps/api,packages}/**/*.integration.test.ts");
  const files: string[] = [];
  for await (const file of glob.scan({ cwd: process.cwd() })) {
    if (file.includes("/node_modules/")) continue;
    if (values.exclude.some((prefix) => file.startsWith(prefix))) continue;
    files.push(file);
  }
  return files.sort();
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** One clone of the migrated database per worker; returns their URLs. */
async function createWorkerDatabases(count: number): Promise<string[]> {
  const template = decodeURIComponent(new URL(baseUrl!).pathname.slice(1));
  // Connected to the template itself: Postgres only refuses the copy while
  // OTHER sessions are connected to it, and this is the one database we know
  // exists. Closed before any test starts.
  const admin = new SQL({ url: baseUrl!, max: 1 });
  const urls: string[] = [];
  try {
    for (let i = 1; i <= count; i++) {
      const name = `${template}_w${i}`;
      await admin.unsafe(
        `DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`,
      );
      await admin.unsafe(
        `CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(template)}`,
      );
      const url = new URL(baseUrl!);
      url.pathname = `/${encodeURIComponent(name)}`;
      urls.push(url.href);
    }
  } finally {
    await admin.close();
  }
  return urls;
}

interface Result {
  file: string;
  ok: boolean;
  attempts: number;
  seconds: number;
}

async function runFile(
  file: string,
  databaseUrl: string,
  worker: number,
): Promise<{ ok: boolean; output: string }> {
  // `2>&1` inside one shell keeps bun's stdout and stderr in order.
  const proc = Bun.spawn(["sh", "-c", 'exec bun test "$1" 2>&1', "sh", file], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      INTEGRATION_WORKER: String(worker),
    },
    stdout: "pipe",
    stdin: "ignore",
  });
  const output = await new Response(proc.stdout).text();
  return { ok: (await proc.exited) === 0, output };
}

function report(result: Result, output: string, worker: number) {
  const label = `${result.file} (${result.seconds.toFixed(1)}s, worker ${worker}${
    result.attempts > 1 ? `, attempt ${result.attempts}` : ""
  })`;
  // Failures print ungrouped so they are visible without expanding anything.
  if (!result.ok) {
    console.log(`FAIL ${label}\n${output}`);
    if (inCI) console.log(`::error file=${result.file}::${result.file} failed`);
    return;
  }
  if (inCI) {
    console.log(`::group::${label}\n${output}::endgroup::`);
  } else {
    console.log(`ok   ${label}`);
  }
}

const files = await findFiles();
if (files.length === 0) {
  console.error("No *.integration.test.ts files found");
  process.exit(1);
}
const workers = Math.min(jobs, files.length);
console.log(`${files.length} files, ${workers} workers`);

const databaseUrls = await createWorkerDatabases(workers);
const queue = [...files];
const results: Result[] = [];
const started = performance.now();

await Promise.all(
  databaseUrls.map(async (databaseUrl, index) => {
    const worker = index + 1;
    for (let file = queue.shift(); file; file = queue.shift()) {
      const fileStarted = performance.now();
      let attempts = 0;
      let run: { ok: boolean; output: string };
      do {
        attempts++;
        run = await runFile(file, databaseUrl, worker);
      } while (!run.ok && attempts <= retries);
      const result: Result = {
        file,
        ok: run.ok,
        attempts,
        seconds: (performance.now() - fileStarted) / 1000,
      };
      results.push(result);
      report(result, run.output, worker);
    }
  }),
);

const wall = (performance.now() - started) / 1000;
const total = results.reduce((sum, r) => sum + r.seconds, 0);
const failed = results.filter((r) => !r.ok).map((r) => r.file);
const slowest = [...results].sort((a, b) => b.seconds - a.seconds).slice(0, 10);

console.log(
  `\n${results.length} files in ${wall.toFixed(0)}s wall (${total.toFixed(0)}s of test time, ${workers} workers)`,
);
console.log("Slowest files:");
for (const r of slowest) console.log(`  ${r.seconds.toFixed(1)}s  ${r.file}`);

if (failed.length > 0) {
  console.log(`\n${failed.length} failed:\n  ${failed.join("\n  ")}`);
  process.exit(1);
}
