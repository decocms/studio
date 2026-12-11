/**
 * Sources Studio acts on itself instead of through a worker
 * (`NATIVE_SOURCES`). A provider has the worker's shape (`worker.ts`), so
 * `action-binding.ts` decides what runs the same way for both; it is given
 * the connection, to load the org's credential behind it.
 */
import type { StudioContext } from "@/core/studio-context";
import type { NativeSource } from "@/storage/channels";
import type { WorkerActor, WorkerTool } from "../worker";
import { jiraProvider } from "./jira";

/** The connection an action runs through, in the org that holds it. */
export interface NativeTarget {
  organizationId: string;
  connectionId: string;
}

export interface NativeProvider {
  /** Every tool the provider has; `action-binding.ts` picks the ones that run. */
  listTools(): Promise<WorkerTool[]>;
  /** `tool` and `args` come from `bindAction`, never straight from a caller. */
  callTool(
    ctx: StudioContext,
    target: NativeTarget,
    tool: string,
    args: Record<string, unknown>,
    actor: WorkerActor,
  ): Promise<unknown>;
}

const PROVIDERS: Record<NativeSource, NativeProvider> = {
  jira: jiraProvider,
};

/** `source`'s provider; undefined for a source a worker serves. */
export function nativeProviderOf(source: string): NativeProvider | undefined {
  return Object.hasOwn(PROVIDERS, source)
    ? PROVIDERS[source as NativeSource]
    : undefined;
}
