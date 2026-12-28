/**
 * Builds apps/web for a CI e2e run before Playwright starts, so the build
 * does not count against the webServer readiness timeout. Skipped outside CI
 * (local runs use the dev server) and when the workflow restored dist from
 * its cache (E2E_SKIP_WEB_BUILD=1).
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (!process.env.CI || process.env.E2E_SKIP_WEB_BUILD === "1") {
  process.exit(0);
}

const started = performance.now();
const build = spawnSync("bun", ["run", "build"], {
  cwd: fileURLToPath(new URL("../../../apps/web", import.meta.url)),
  env: { ...process.env, E2E_TEST_HOOKS: "1" },
  stdio: "inherit",
});
if (build.error) throw build.error;
if (build.status !== 0) {
  console.error(`[e2e] web build failed (exit ${build.status})`);
  process.exit(build.status ?? 1);
}
console.log(
  `[e2e] web build finished in ${Math.round((performance.now() - started) / 1000)}s`,
);
