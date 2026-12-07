export type PackageManager = "npm" | "pnpm" | "yarn" | "bun" | "deno";

export type VMRuntime = "node" | "bun" | "deno";

export const PACKAGE_MANAGER_CONFIG: Record<
  PackageManager,
  {
    install: string;
    run: (script: string) => string;
    runtime: VMRuntime;
  }
> = {
  npm: {
    install: "npm install",
    run: (s) => `npm run ${s}`,
    runtime: "node",
  },
  pnpm: {
    install: "pnpm install",
    run: (s) => `pnpm run ${s}`,
    runtime: "node",
  },
  yarn: {
    install: "yarn install",
    run: (s) => `yarn run ${s}`,
    runtime: "node",
  },
  bun: {
    install: "bun install",
    run: (s) => `bun run ${s}`,
    runtime: "bun",
  },
  deno: {
    install: "deno install",
    run: (s) => `deno task ${s}`,
    runtime: "deno",
  },
};

/** Cap on an install/dev command override; the sandbox daemon enforces the same. */
export const RUNTIME_COMMAND_MAX = 1000;

/**
 * A `metadata.runtime.installCommand` / `devCommand` value as the sandbox
 * should get it: trimmed, or null when unset, blank or not a string (the
 * metadata column is JSON, so the static type can't be trusted).
 */
export function normalizeRuntimeCommand(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * The Freestyle VM sizes a project may pick. `medium`, the default, is 4 vCPU,
 * 8 GiB and 32 GB of disk; `small` is 2 vCPU, 4 GiB and 32 GB.
 */
export const VM_SIZES = ["small", "medium"] as const;
export type VmSize = (typeof VM_SIZES)[number];
