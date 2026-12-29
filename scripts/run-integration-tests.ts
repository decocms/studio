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
 * The same goes for the filesystem: each worker runs its files from its own
 * empty working directory (the file is passed by absolute path), so the
 * cwd-relative `./data/assets` that DevObjectStorage writes, and that several
 * files wipe for the same org ids, is per worker too.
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
 *   --timeout S      kill a file still running after S seconds (default 600)
 *   --exclude PATH   skip files under this path prefix (repeatable)
 *
 * A file whose run crashed Bun itself (its crash banner is in the output, or a
 * signal killed it) runs once more even with --retries 0: the runtime failed,
 * not a test. A test failure is never retried beyond --retries.
 *
 * Exit codes: 0 all passed, 1 at least one file failed, 2 the runner itself
 * could not run (bad arguments, no files, database setup failed).
 */

import { SQL } from "bun";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const SEARCH_ROOTS = ["apps/api", "packages"];

const { values } = parseArgs({
  options: {
    jobs: { type: "string", default: process.env.INTEGRATION_JOBS ?? "4" },
    retries: { type: "string", default: "0" },
    timeout: { type: "string", default: "600" },
    exclude: { type: "string", multiple: true, default: [] },
  },
});

const jobs = Number.parseInt(values.jobs, 10);
const retries = Number.parseInt(values.retries, 10);
const timeoutSeconds = Number.parseInt(values.timeout, 10);
if (!(jobs >= 1) || !(retries >= 0) || !(timeoutSeconds >= 1)) {
  console.error("--jobs and --timeout must be >= 1, --retries >= 0");
  process.exit(2);
}

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl) {
  console.error("DATABASE_URL must point at the migrated test database");
  process.exit(2);
}

const inCI = process.env.GITHUB_ACTIONS === "true";

// Bun prints this banner when the runtime itself panics ("oh no: Bun has
// crashed. This indicates a bug in Bun, not your code.").
const BUN_CRASH = /Bun has crashed|panic: Segmentation fault/;

async function findFiles(): Promise<string[]> {
  // One scan per root: Bun.Glob's scan does not expand a brace group that
  // contains a `/`.
  const glob = new Bun.Glob("**/*.integration.test.ts");
  const files: string[] = [];
  for (const root of SEARCH_ROOTS) {
    for await (const rel of glob.scan({ cwd: join(process.cwd(), root) })) {
      const file = `${root}/${rel}`;
      if (file.includes("/node_modules/")) continue;
      if (values.exclude.some((prefix) => file.startsWith(prefix))) continue;
      files.push(file);
    }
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

async function workerDirectory(worker: number): Promise<string> {
  const dir = join(
    process.env.RUNNER_TEMP ?? tmpdir(),
    `integration-worker-${worker}`,
  );
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return dir;
}

async function runFile(
  file: string,
  databaseUrl: string,
  worker: number,
  cwd: string,
): Promise<{ ok: boolean; crashed: boolean; output: string }> {
  // `2>&1` inside one shell keeps bun's stdout and stderr in order. The
  // per-test timeout is the unit tier's: with bun's default 5s, a busy CI
  // machine fails tests that pass (TESTING.md).
  const absolute = resolve(file);
  const proc = Bun.spawn(
    ["sh", "-c", 'exec bun test --timeout=30000 "$1" 2>&1', "sh", absolute],
    {
      cwd,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        INTEGRATION_WORKER: String(worker),
      },
      stdout: "pipe",
      stdin: "ignore",
    },
  );
  // A hung file would otherwise hold its worker until the job timeout, which
  // discards every buffered output and never says which file it was.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutSeconds * 1000);
  const output = await new Response(proc.stdout).text();
  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) {
    return {
      ok: false,
      crashed: false,
      output: `${output}\nKilled after ${timeoutSeconds}s (--timeout)\n`,
    };
  }
  return {
    ok: code === 0,
    // glibc aborts on a corrupted heap ("malloc(): unsorted double linked list
    // corrupted") without Bun's banner, so a signal counts too.
    crashed: code !== 0 && (proc.signalCode !== null || BUN_CRASH.test(output)),
    output,
  };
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
    // Workflow commands only count at the start of a line.
    const nl = output.endsWith("\n") ? "" : "\n";
    console.log(`::group::${label}\n${output}${nl}::endgroup::`);
  } else {
    console.log(`ok   ${label}`);
  }
}

const files = await findFiles();
if (files.length === 0) {
  console.error("No *.integration.test.ts files found");
  process.exit(2);
}
const workers = Math.min(jobs, files.length);
console.log(`${files.length} files, ${workers} workers`);

let databaseUrls: string[];
try {
  databaseUrls = await createWorkerDatabases(workers);
} catch (error) {
  console.error("Could not create the worker databases:", error);
  process.exit(2);
}
const queue = [...files];
const results: Result[] = [];
const started = performance.now();

await Promise.all(
  databaseUrls.map(async (databaseUrl, index) => {
    const worker = index + 1;
    const cwd = await workerDirectory(worker);
    for (let file = queue.shift(); file; file = queue.shift()) {
      const fileStarted = performance.now();
      let attempts = 0;
      let ok = false;
      let output = "";
      let crashRetried = false;
      let retryCrash = false;
      do {
        attempts++;
        const run = await runFile(file, databaseUrl, worker, cwd);
        ok = run.ok;
        const crashed = run.crashed;
        // Every attempt's output is kept, so a pass on retry still shows the
        // failure it recovered from.
        output +=
          attempts > 1 || !ok
            ? `--- attempt ${attempts}${crashed ? " (Bun crashed)" : ""} ---\n${run.output}`
            : run.output;
        // One extra run for a runtime crash, on top of --retries.
        retryCrash = crashed && !crashRetried && attempts > retries;
        if (retryCrash) {
          crashRetried = true;
          // Printed ungrouped, like a failure, so the crash stays visible even
          // when the next attempt passes.
          console.log(
            `CRASH ${file} (worker ${worker}, attempt ${attempts}), running it once more\n${run.output}`,
          );
          if (inCI) {
            console.log(`::warning file=${file}::Bun crashed running ${file}`);
          }
        }
      } while (!ok && (attempts <= retries || retryCrash));
      const result: Result = {
        file,
        ok,
        attempts,
        seconds: (performance.now() - fileStarted) / 1000,
      };
      results.push(result);
      report(result, output, worker);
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
