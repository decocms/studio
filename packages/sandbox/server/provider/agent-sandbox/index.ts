export {
  AgentSandboxProvider,
  PREVIEW_NOT_READY_HEADER,
  type PortForwarder,
} from "./runner";
import type { AgentSandboxProvider } from "./runner";

/** What Studio calls, served in-process or by `RemoteSandboxProvider`. */
export type SandboxProvider = Pick<
  AgentSandboxProvider,
  | "ensure"
  | "delete"
  | "lastTermination"
  | "alive"
  | "watchClaimLifecycle"
  | "hasSchedulableCapacity"
  | "getPreviewUrl"
  | "proxyDaemonRequest"
  | "adoptLiveClaim"
  | "resolvePreviewUpstreamUrl"
  | "proxyPreviewRequest"
  | "markTenantPoolsDirty"
  | "releaseAfter"
  | "renewTtl"
  | "close"
> & {
  /** Exists but should be `ensure`d, not reused. Absent: never. */
  stale?(handle: string): Promise<boolean>;
};
export {
  allocationsMatchingPush,
  normalizeRepoUrl,
  renderTenantPoolWarmPools,
  resolveTenantPoolBinding,
  tenantPoolAllocations,
  TenantPoolCapacityError,
  tenantPoolFieldsSchema,
  tenantPoolRepoSchema,
  tenantPoolSchema,
  type SandboxWarmPoolObject,
  type TenantPool,
  type TenantPoolFieldsInput,
  type TenantPoolInput,
  type TenantPoolRepo,
  type TenantPoolRepoInput,
} from "./tenant-pools";
// Lifecycle types live in their own module (no K8s deps) so type-only
// consumers — notably the studio web bundle — can import them safely.
export type { ClaimFailureReason, ClaimPhase } from "./lifecycle-types";
