/**
 * Sources Studio acts on itself instead of through a worker
 * (`NATIVE_SOURCES`). Each is a `ChannelProvider` like a worker's
 * (`provider.ts`), so `action-binding.ts` decides what runs the same way for
 * both; it is given the connection, to load the org's credential behind it.
 */
import type { NativeSource } from "@/storage/channels";
import type { ChannelProvider } from "../provider";
import { chatProvider } from "./chat";
import { jiraProvider } from "./jira";

const PROVIDERS: Record<NativeSource, ChannelProvider> = {
  jira: jiraProvider,
  chat: chatProvider,
};

let testProvider: ChannelProvider | null = null;

/** `source`'s provider; undefined for a source a worker serves. */
export function nativeProviderOf(source: string): ChannelProvider | undefined {
  if (testProvider?.source === source) return testProvider;
  return Object.hasOwn(PROVIDERS, source)
    ? PROVIDERS[source as NativeSource]
    : undefined;
}

/**
 * Tests of what every native provider goes through (the webhook route)
 * register one of their own, under a source no provider has; null removes it.
 */
export function __setNativeProviderForTesting(
  provider: ChannelProvider | null,
): void {
  if (provider && Object.hasOwn(PROVIDERS, provider.source)) {
    throw new Error(`'${provider.source}' already has a native provider.`);
  }
  testProvider = provider;
}
