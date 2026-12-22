import { describe, expect, it } from "bun:test";
import { Glob } from "bun";

// Step-2 exit gate: the portable to-move set must not reach the cluster tree
// via relative imports. The guard targets the three cluster-only trees the
// extraction is severing — `api/routes/decopilot`, `ai-providers`, `shared`
// (see plan §H Task 9, "no production harness source reaches
// ../../api/routes/decopilot/*, ../../ai-providers/*, or ../../shared/*").
//
// `core`/`storage`/`tools` are intentionally NOT in the pattern: the
// cluster-side DI assembler (`decopilot/harness-deps.ts`) legitimately keeps
// its `StudioContext` reach. That cluster file is outside the portable lib
// subtree guarded by the lint rule.
//
// Excludes:
//  - *.integration.test.ts (DB-backed; stays studio-side, not packaged)
//  - index.ts (the top-level Studio barrel)
const CROSS_TREE =
  /from\s+["'](?:\.\.\/)+(?:api\/routes\/decopilot|ai-providers|shared)\//;

// Each test reads every .ts file under this directory (~190 files). In CI one
// scan took 1.1s and the other 8.4s under `bun test --parallel`, past bun's 5s
// default. Nothing here depends on timing, so a generous budget only absorbs
// runner load.
const SCAN_TIMEOUT_MS = 60_000;

describe("harness tree is cross-tree-free", () => {
  it(
    "has no portable source reaching the cluster tree",
    async () => {
      const root = new URL("./", import.meta.url).pathname;
      const offenders: string[] = [];
      for await (const rel of new Glob("**/*.ts").scan(root)) {
        if (rel.endsWith(".integration.test.ts")) continue;
        const base = rel.split("/").pop()!;
        if (rel === base && base === "index.ts") continue;
        const src = await Bun.file(root + rel).text();
        if (CROSS_TREE.test(src)) offenders.push(rel);
      }
      expect(offenders).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );
});

// Option-b sandbox decoupling: the portable harness was extracted to
// `@/harnesses/lib` (guarded there by apps/api/src/harnesses/lib/no-cross-tree.test.ts).
// What remains in this directory is the cluster island, which sits ABOVE
// `@decocms/sandbox` in the package DAG, so a `@decocms/sandbox` import here is
// not a layering violation — but we still keep that surface explicit and small.
// Only the dispatch/fs glue modules may bridge into sandbox:
//  - `sandbox-dispatch-client.ts` runs claude-code inside the sandbox and needs
//    the provider to provision the pod and proxy the daemon request.
//  - `agent-sandbox-fs.ts` constructs the hosted provider + fs hooks.
// Every other production file consumes the harness-owned flat `SandboxFsHooks`
// via DI and stays sandbox-free.
const SANDBOX_GLUE = new Set([
  "sandbox-dispatch-client.ts",
  "decopilot/built-in-tools/agent-sandbox-fs.ts",
]);
const SANDBOX_IMPORT = /from\s+["']@decocms\/sandbox/;

describe("harness tree is @decocms/sandbox-free", () => {
  it(
    "has no portable source importing @decocms/sandbox (only the glue + tests)",
    async () => {
      const root = new URL("./", import.meta.url).pathname;
      const offenders: string[] = [];
      for await (const rel of new Glob("**/*.ts").scan(root)) {
        if (rel.endsWith(".test.ts")) continue; // tests MAY import sandbox
        if (SANDBOX_GLUE.has(rel)) continue; // the isolated glue seam
        const src = await Bun.file(root + rel).text();
        if (SANDBOX_IMPORT.test(src)) offenders.push(rel);
      }
      expect(offenders).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );
});
