/**
 * Sources Studio acts on itself instead of through a worker
 * (`NATIVE_SOURCES`). Each is a `ChannelProvider` like a worker's
 * (`provider.ts`), so `action-binding.ts` decides what runs the same way for
 * both; it is given the connection, to load the org's credential behind it.
 */
import type { NativeSource } from "@/storage/channels";
import type { ChannelProvider } from "../provider";
import { jiraProvider } from "./jira";

const PROVIDERS: Record<NativeSource, ChannelProvider> = {
  jira: jiraProvider,
};

/** `source`'s provider; undefined for a source a worker serves. */
export function nativeProviderOf(source: string): ChannelProvider | undefined {
  return Object.hasOwn(PROVIDERS, source)
    ? PROVIDERS[source as NativeSource]
    : undefined;
}
