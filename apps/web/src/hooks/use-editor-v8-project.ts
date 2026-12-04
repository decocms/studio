/**
 * Whether the current project (the URL's scope) has "Editor v8" on
 * (`isEditorV8Project`, set in its settings, Site). With no project in scope
 * (an org-level screen or chat), or while the project row loads, it reads as
 * off, which is main's behaviour.
 */

import { isEditorV8Project } from "@decocms/shared/editor-v8";
import { useScopeId } from "@/hooks/use-project-scope";
import { useVirtualMCPNonBlocking } from "@/sdk";

export function useCurrentProjectEditorV8(): boolean {
  const project = useVirtualMCPNonBlocking(useScopeId());
  return isEditorV8Project(project?.metadata);
}
