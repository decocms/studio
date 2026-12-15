/**
 * The edits the Experiments tab and the Campaigns view make to the
 * `experiments` and `campaigns` blocks (named-rules.ts), as changes for one
 * guarded `blocks.apply` into the draft (use-apply-named-rule.ts). Pure, so
 * the views and the tests share them. Nothing here writes a published site:
 * every change goes live with the normal Publish.
 */

import {
  type CampaignWindow,
  type NamedRuleKind,
  namedRuleKindInfo,
  namedRuleOf,
  type NamedRuleValue,
  readNamedRuleBlock,
  withNamedRuleEntry,
  withoutNamedRuleEntry,
} from "./named-rules";
import {
  type NamedRulePick,
  newNameProblem,
  type NewNameProblem,
} from "./named-rule-picker";
import type { NamedRuleChange } from "./use-apply-named-rule";

/**
 * The change that sets `name` to `value` (a new name is added last, every
 * other name kept as saved). `null` when the block holds something else: it
 * is never written over.
 */
export function planNamedRuleSet<K extends NamedRuleKind>(
  decofile: Record<string, unknown>,
  kind: K,
  name: string,
  value: NamedRuleValue<K>,
): NamedRuleChange | null {
  const read = readNamedRuleBlock(decofile, kind);
  if (read.kind === "conflict") return null;
  return {
    writes: {
      [namedRuleKindInfo(kind).blockKey]: withNamedRuleEntry(
        read.block,
        kind,
        name,
        value as never,
      ),
    },
  };
}

/**
 * The change that adds a new name. `problem` when the name can't be used
 * (empty, taken by a readable entry, reserved) or the block holds something
 * else. An entry whose value can't be read is replaced.
 */
export function planNamedRuleCreate<K extends NamedRuleKind>(
  decofile: Record<string, unknown>,
  kind: K,
  name: string,
  value: NamedRuleValue<K>,
): { change: NamedRuleChange } | { problem: NewNameProblem | "conflict" } {
  const read = readNamedRuleBlock(decofile, kind);
  if (read.kind === "conflict") return { problem: "conflict" };
  // Only a readable entry is taken (`namedRuleExists`): one Studio can't read
  // isn't listed, so creating that name writes a readable value in its place,
  // as the rule picker's create does.
  const problem = newNameProblem(name, Object.keys(read.values));
  if (problem) return { problem };
  return { change: planNamedRuleSet(decofile, kind, name.trim(), value)! };
}

/**
 * Renaming a variant whose rule (`rule`, with a saved rule resolved) names a
 * campaign: the pick that gives the variant its own campaign, called
 * `nextName`, with the dates the current one has. The current campaign stays
 * for any other variant that uses it; on a hosted draft Studio doesn't hold
 * every page, so it can't tell. `null` for a rule that names no campaign.
 */
export function planCampaignVariantRename(
  decofile: Record<string, unknown>,
  rule: unknown,
  nextName: string,
):
  | { kind: "pick"; pick: NamedRulePick }
  | { kind: "noop" }
  | { kind: "problem"; problem: NewNameProblem | "conflict" | "missing" }
  | null {
  const named = namedRuleOf(rule);
  if (named?.kind !== "campaigns") return null;
  const name = nextName.trim();
  if (name === named.name) return { kind: "noop" };
  const read = readNamedRuleBlock(decofile, "campaigns");
  if (read.kind === "conflict") return { kind: "problem", problem: "conflict" };
  const problem = newNameProblem(name, Object.keys(read.values));
  if (problem) return { kind: "problem", problem };
  // Without its dates the copy would always run.
  if (!Object.hasOwn(read.values, named.name)) {
    return { kind: "problem", problem: "missing" };
  }
  return {
    kind: "pick",
    pick: {
      kind: "campaigns",
      name,
      create: { window: read.values[named.name]! },
    },
  };
}

/**
 * The change that removes `name` from the block; `null` when there's
 * nothing to remove. Pages that still use it are left as they are (the
 * site's `deco check` reports a rule naming a missing test or campaign), and
 * Undo puts it back.
 */
export function planNamedRuleDelete(
  decofile: Record<string, unknown>,
  kind: NamedRuleKind,
  name: string,
): NamedRuleChange | null {
  const read = readNamedRuleBlock(decofile, kind);
  if (read.kind !== "saved" || !Object.hasOwn(read.block, name)) return null;
  return {
    writes: {
      [namedRuleKindInfo(kind).blockKey]: withoutNamedRuleEntry(
        read.block,
        name,
      ),
    },
  };
}

/**
 * Undo of a delete: the change that puts back only `name`, with the value it
 * had (`raw`, as stored), onto the block as it is now, so a test or campaign
 * created since stays. `null` when the name is back already (nothing to
 * undo) or the block holds something else.
 */
export function planNamedRuleRestore(
  decofile: Record<string, unknown>,
  kind: NamedRuleKind,
  name: string,
  raw: unknown,
): NamedRuleChange | null {
  if (raw === undefined) return null;
  const read = readNamedRuleBlock(decofile, kind);
  if (read.kind === "conflict" || Object.hasOwn(read.block, name)) return null;
  return {
    writes: {
      [namedRuleKindInfo(kind).blockKey]: withNamedRuleEntry(
        read.block,
        kind,
        name,
        raw as never,
      ),
    },
  };
}

/**
 * How a name in the draft compares with the published site:
 *
 * - `new`: published content doesn't have it yet;
 * - `changed`: it's there with another share or window;
 * - `published`: the same.
 *
 * `null` while the published content isn't known.
 */
export type NamedRuleEntryState = "new" | "changed" | "published";

export function namedRuleEntryState(
  published: Record<string, unknown> | null,
  kind: NamedRuleKind,
  name: string,
  value: number | CampaignWindow,
): NamedRuleEntryState | null {
  if (!published) return null;
  const read = readNamedRuleBlock(published, kind);
  if (read.kind !== "saved" || !Object.hasOwn(read.values, name)) return "new";
  return sameValue(read.values[name]!, value) ? "published" : "changed";
}

/** The published share or window of `name`, if it has one. */
export function publishedNamedRuleValue<K extends NamedRuleKind>(
  published: Record<string, unknown> | null,
  kind: K,
  name: string,
): NamedRuleValue<K> | undefined {
  if (!published) return undefined;
  const read = readNamedRuleBlock(published, kind);
  if (read.kind !== "saved") return undefined;
  return read.values[name] as NamedRuleValue<K> | undefined;
}

/**
 * The names the published site has that the draft removed: they stop at the
 * next Publish.
 */
export function namedRulesRemovedInDraft(
  decofile: Record<string, unknown>,
  published: Record<string, unknown> | null,
  kind: NamedRuleKind,
): string[] {
  if (!published) return [];
  const live = readNamedRuleBlock(published, kind);
  if (live.kind !== "saved") return [];
  const draft = readNamedRuleBlock(decofile, kind);
  const kept = draft.kind === "conflict" ? {} : draft.values;
  return Object.keys(live.values).filter((name) => !Object.hasOwn(kept, name));
}

function sameValue(
  a: number | CampaignWindow,
  b: number | CampaignWindow,
): boolean {
  if (typeof a === "number" || typeof b === "number") return a === b;
  return sameMoment(a.start, b.start) && sameMoment(a.end, b.end);
}

function sameMoment(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a === b || new Date(a).getTime() === new Date(b).getTime();
}
