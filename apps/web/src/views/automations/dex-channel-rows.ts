/**
 * The rows of the built-in Dex's channel switches, from what the server says
 * (AUTOMATION_DEX_CHANNELS_GET) and the org's channel connections.
 */
import type {
  StudioToolInput,
  StudioToolOutput,
} from "@decocms/shared/tools/tool-io";
import { channelConnectionLabel, channelName } from "@/lib/channel-accounts";

export type DexChannelsChange = StudioToolInput<"AUTOMATION_DEX_CHANNELS_SET">;

export interface DexChannelRow {
  key: string;
  source: string;
  label: string;
  /** One connection of the source above it. */
  nested: boolean;
  /** The org has no connection of this source yet. */
  unused: boolean;
  on: boolean;
  /** What moving the switch writes. Back where it would be with no entry,
   *  the entry is cleared (null) and follows the default again. */
  change: DexChannelsChange;
}

/**
 * One row per source Dex answers on by default, the org set, or has a
 * connection of, the defaults first. Under it, one per connection, when there
 * is more than one or one of them was set by itself.
 */
export function dexChannelRows(
  view: Pick<
    StudioToolOutput<"AUTOMATION_DEX_CHANNELS_GET">,
    "sources" | "connections"
  >,
  connections: readonly {
    id: string;
    source: string;
    external_id: string;
    name: string | null;
    virtual: boolean;
  }[],
): DexChannelRow[] {
  const entries = new Map(view.connections.map((c) => [c.connection_id, c.on]));
  const flip = (on: boolean, unset: boolean) => (!on === unset ? null : !on);
  return [...view.sources]
    .sort((a, b) => Number(b.default) - Number(a.default))
    .flatMap((s) => {
      const own = connections.filter((c) => c.source === s.source);
      if (!s.default && s.override === null && own.length === 0) return [];
      const listed =
        own.length > 1 || own.some((c) => entries.has(c.id)) ? own : [];
      return [
        {
          key: `${s.source}:${s.event_type}`,
          source: s.source,
          label: channelName(s.source),
          nested: false,
          unused: own.length === 0,
          on: s.on,
          change: {
            sources: [
              {
                source: s.source,
                event_type: s.event_type,
                on: flip(s.on, s.default),
              },
            ],
          },
        },
        ...listed.map((c) => {
          const on = entries.get(c.id) ?? s.on;
          return {
            key: c.id,
            source: c.source,
            label: channelConnectionLabel(c),
            nested: true,
            unused: false,
            on,
            change: {
              connections: [{ connection_id: c.id, on: flip(on, s.on) }],
            },
          };
        }),
      ];
    });
}
