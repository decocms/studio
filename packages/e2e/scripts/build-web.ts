/**
 * Builds apps/web for a CI e2e run, before Playwright starts any webServer.
 *
 * CI serves the production build through `vite preview` (see
 * playwright.config.ts). The build used to run inside that webServer
 * command, so a cold build (100s+ on a CI runner while the API server boots
 * next to it) counted against the 120s readiness timeout and intermittently
 * failed the shard. Here it runs to completion first, and the webServer only
 * has to start `vite preview`.
 *
 * No-op outside CI (local runs use the Vite dev server) and when the workflow
 * restored apps/web/dist from its input-hash cache (E2E_SKIP_WEB_BUILD=1).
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
