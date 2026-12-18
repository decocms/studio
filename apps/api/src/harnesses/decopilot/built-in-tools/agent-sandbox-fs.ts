/**
 * Hosted AgentSandbox filesystem glue.
 *
 * Isolates the `@decocms/sandbox` builder + hosted sandbox-provisioning
 * `@/` imports that the portable built-in tools must NOT carry. The harness VM
 * tools consume the narrow `SandboxFsHooks` returned here and never depend on
 * the hosted provider implementation (spec §4.3).
 */

import { createSandboxFsHooks } from "@decocms/sandbox/provider";
import type { SandboxProvider } from "@decocms/sandbox/provider/agent-sandbox";
import { WellKnownOrgMCPId } from "@decocms/shared/sdk";
import { intersectPermission } from "@/auth/api-key-permissions";
import { getUserId, type StudioContext } from "@/core/studio-context";
import {
  agentSurfaceGrantsFor,
  memberAuthority,
} from "@/harnesses/org-mcp-grants";
import { virtualMcpExposedTools } from "@/mcp-clients/virtual-mcp";
import { mintMcpEndpoint } from "@/mcp-clients/virtual-mcp/mint-endpoint";
import { getAgentSandboxProvider } from "@/sandbox/lifecycle";
import { ensureSandbox } from "@/tools/sandbox/start";
import { removeSandboxMapEntry } from "@/tools/sandbox/sandbox-map";
import type { SandboxFsHooks } from "@/harnesses/lib/decopilot/built-in-tools/vm-tools/sandbox-fs-hooks-types";

/**
 * Fire-and-forget: mint the run's virtual-MCP endpoint and have the daemon
 * materialize the tool catalog + endpoint file under `<repo>/.deco/tools/` so
 * agents can script tool calls (see the tool-scripting skill). Hosted
 * harnesses drive the daemon via fs/exec routes without a /dispatch envelope,
 * so the daemon's own onDispatchMcp hook never fires on this path — this call
 * is its cloud-side counterpart. Minted here (not passed in) because
 * decopilot's stream input carries the in-process sentinel `mcp.url === ""`,
 * and minting lazily keys the endpoint's TTL to the actual provisioning.
 * Failures only warn: the run must never depend on it.
 *
 * The key carries what the user could call through the agent's surface
 * themselves, never more: an API key is authorized by its allowlist alone, so
 * a wider key would be the escalation. A run started by an API key gets the
 * part of that surface its key allows.
 */
export async function syncToolsCatalog(
  ctx: StudioContext,
  runner: SandboxProvider,
  handle: string,
  vm: { virtualMcpId: string },
): Promise<void> {
  try {
    const organization = ctx.organization;
    const userId = getUserId(ctx);
    if (!organization || !userId) return;
    const [agent, authority] = await Promise.all([
      ctx.storage.virtualMcps.findById(vm.virtualMcpId, organization.id),
      memberAuthority(ctx.db, organization.id, userId),
    ]);
    if (agent?.organization_id !== organization.id) return;
    const surface = agentSurfaceGrantsFor({
      ...authority,
      exposed: await virtualMcpExposedTools(agent, ctx),
      selfConnectionId: WellKnownOrgMCPId.SELF(organization.id),
    });
    let permissions = surface;
    if (ctx.boundAuth.isApiKeyPrincipal) {
      // A key mints nothing wider than itself, as API_KEY_CREATE requires: the
      // surface is cut down to the calling key's allowlist (a map read for
      // another org counts as empty). `canGrant` stays as the final word.
      permissions = intersectPermission(
        ctx.auth.permissionsOrganizationId === organization.id
          ? (ctx.auth.permissions ?? {})
          : {},
        surface,
      );
      if (
        Object.keys(permissions).length === 0 ||
        !(await ctx.access.canGrant(permissions))
      ) {
        return;
      }
    }
    const mcp = await mintMcpEndpoint(
      ctx,
      vm.virtualMcpId,
      organization,
      "tool-scripting",
      "agent-tools",
      undefined,
      permissions,
    );
    const res = await runner.proxyDaemonRequest(
      handle,
      "/_sandbox/tools/sync",
      {
        method: "POST",
        headers: new Headers({ "content-type": "application/json" }),
        body: JSON.stringify(mcp),
      },
    );
    if (!res.ok) {
      console.warn(
        "[agent-sandbox-fs] tools/sync failed",
        res.status,
        await res.text().catch(() => ""),
      );
    }
  } catch (err) {
    console.warn("[agent-sandbox-fs] tools/sync failed", err);
  }
}

/**
 * Build hosted AgentSandbox fs hooks for a (virtualMcp, branch, user) tuple.
 *
 * Behavior-identical to the block formerly inline in `buildAllTools`: the
 * provider is resolved eagerly, while the
 * sandbox PROVISIONING stays lazy behind the memoized `ensureHandle` closure —
 * `ensureSandbox` only runs on the first VM-tool invocation. The
 * handle-resolution + auto-restart retry layer lives inside
 * `createSandboxFsHooks`, so the VM tools never touch `SandboxProvider`.
 */
export async function buildAgentSandboxFs(
  ctx: StudioContext,
  vm: {
    virtualMcpId: string;
    branch: string;
    userId: string;
    /** When true, tools/sync fires after each (re)provisioning — see
     *  `syncToolsCatalog`. */
    syncTools?: boolean;
    /** Stamped as `x-thread-id` on every daemon call so the daemon repoints
     *  `/app/org/output` and `/app/org/upload` at this thread's org-fs
     *  subtree. */
    threadId?: string;
  },
): Promise<SandboxFsHooks> {
  const runner = await getAgentSandboxProvider(ctx);
  let cached: Promise<string> | null = null;
  const ensureHandle = () => {
    if (!cached) {
      cached = ensureSandbox(
        { virtualMcpId: vm.virtualMcpId, branch: vm.branch },
        ctx,
      ).then((entry) => entry.sandboxHandle);
      // Reset on failure so the next tool call retries instead of
      // permanently caching a rejected promise.
      cached.catch(() => {
        cached = null;
      });
      // Attached to every fresh `cached` (not once per build) so an
      // auto-restarted sandbox — whose new workspace lost the catalog —
      // gets re-synced too. Provisioning stays lazy: this only fires when
      // a VM tool actually ensures the sandbox.
      if (vm.syncTools) {
        void cached
          .then((handle) =>
            syncToolsCatalog(ctx, runner, handle, {
              virtualMcpId: vm.virtualMcpId,
            }),
          )
          .catch(() => {});
      }
    }
    return cached;
  };
  // Ephemeral agents have no restart button, so the call layer auto-restarts on
  // proxy failure.
  const canAutoRestart = vm.branch === "ephemeral";
  const invalidateHandle = async (opts?: { force?: boolean }) => {
    cached = null;
    // `force` (set by the retry layer when the daemon reported the sandbox is
    // provably GONE — 404) reaps + respawns even for non-auto-restart branches:
    // a reaped sandbox has no working tree left to preserve, so recovering an
    // in-flight run beats surfacing a sticky failure after infra dropped it.
    if (!canAutoRestart && !opts?.force) return;
    // Reap the vmMap entry so the next `ensureSandbox` provisions fresh rather
    // than returning the dead vmId from the fast path.
    try {
      await removeSandboxMapEntry(
        ctx.storage.virtualMcps,
        vm.virtualMcpId,
        vm.userId,
        vm.userId,
        vm.branch,
      );
    } catch (err) {
      console.warn("[agent-sandbox-fs] failed to reap vmMap entry", err);
    }
  };
  return createSandboxFsHooks(runner, {
    ensureHandle,
    invalidateHandle,
    canAutoRestart,
    threadId: vm.threadId,
  });
}

/**
 * Probe whether the attached sandbox is a Deco CMS site — i.e. its repo
 * checkout contains a `.deco/` directory. Gates the CMS-content rules block in
 * the coding-workspace prompt (see `DECO_CMS_CONTENT_RULES`) so non-deco repos
 * don't carry it as dead weight.
 *
 * Runs `test -d .deco` from the daemon's default bash cwd (the repo root). It
 * reuses `buildAgentSandboxFs`, so the sandbox `ensureSandbox` resolution is
 * memoized: on an already-running sandbox (the common case for an active coding
 * thread) this is a cheap proxied bash call; on the first turn it provisions
 * the same sandbox the VM file tools will use moments later.
 *
 * Fails OPEN (returns `true`) on any error: an indeterminate probe must not
 * strip the guardrails from a genuine deco site, whose whole failure mode is
 * silent data loss (editing `*.gen.*` instead of `.deco/blocks/`).
 */
export async function sandboxIsDecoSite(
  ctx: StudioContext,
  vm: { virtualMcpId: string; branch: string; userId: string },
): Promise<boolean> {
  try {
    const fs = await buildAgentSandboxFs(ctx, vm);
    const { stdout } = await fs.onBash("test -d .deco && echo __DECO_SITE__");
    return stdout.includes("__DECO_SITE__");
  } catch (err) {
    console.warn(
      "[agent-sandbox-fs] .deco probe failed; assuming deco site",
      err,
    );
    return true;
  }
}
