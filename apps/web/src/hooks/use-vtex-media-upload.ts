import { useScopeId } from "@/hooks/use-project-scope";
import { useVirtualMCPNonBlocking } from "@/sdk";

/**
 * Whether the current project turned on VTEX media uploads
 * (`metadata.vtexMediaUpload`, its Site settings): media optimized in the
 * browser, uploads to the store's VTEX, the bucket fallback, video posters
 * and embeds. Off, or with no project in scope, uploads behave as before it.
 */
export function useVtexMediaUpload(): boolean {
  const project = useVirtualMCPNonBlocking(useScopeId());
  return project?.metadata?.vtexMediaUpload === true;
}
