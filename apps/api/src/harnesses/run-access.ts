/**
 * What one sandbox run may reach, derived from what started it. The run's org,
 * its key's org and the orgs its `decocms` CLI holds a token for are all read
 * from this, so widening or narrowing a run's access is a change here rather
 * than at every place that used to take the org off the context.
 */

/** One org a run acts in. `fs` is its access to that org's filesystem. */
export interface RunAccessOrg {
  id: string;
  slug?: string;
  name?: string;
  fs: "read" | "write";
}

/**
 * Which channel conversations a run sees and whether it may post to them.
 * Not set by any trigger yet.
 */
export interface RunConversationScope {
  conversations?: string[];
  labelValueIds?: string[];
  canSend: boolean;
}

export interface RunAccess {
  /** The org the run is dispatched in: its thread, key and sandbox live here. */
  host: RunAccessOrg;
  /** Every org the run reaches, the host included. */
  orgs: RunAccessOrg[];
  /** Absent: no conversation scope, the run sees what its key allows. */
  conversations?: RunConversationScope;
}

/** What started the run: the inputs its access is decided from. */
export interface RunTrigger {
  organization: { id: string; slug?: string; name?: string };
  /** `runMetadata.runClass`: set by the board and by triggered runs. */
  runClass: string | undefined;
  threadId: string;
}

/**
 * The access a run's trigger justifies. Every trigger (chat, board task,
 * automation, channel message) gets its host org alone, with write access to
 * its filesystem and no conversation scope, which is what every run had
 * before this spec existed.
 */
export function runAccessFor(trigger: RunTrigger): RunAccess {
  const { id, slug, name } = trigger.organization;
  const host: RunAccessOrg = { id, slug, name, fs: "write" };
  return { host, orgs: [host] };
}
