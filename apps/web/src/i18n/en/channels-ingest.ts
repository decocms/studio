export const channelsIngest = {
  "channelsIngest.title": "What this connection ingests",
  "channelsIngest.description":
    "The conversations this account is in. Ticked ones are brought into this organization.",
  "channelsIngest.refresh": "Refresh",
  "channelsIngest.refreshing": "Refreshing…",
  "channelsIngest.refreshHint": "Ask {channel} for the current list",
  "channelsIngest.search": "Search conversations",
  "channelsIngest.show.all": "All",
  "channelsIngest.show.ticked": "Ticked",
  "channelsIngest.show.external": "With external members",
  "channelsIngest.tickShown": "Tick every conversation shown",
  "channelsIngest.tickedCount": "{ticked} of {total} ticked",
  "channelsIngest.noMatch": "No conversation matches.",
  "channelsIngest.showMore": "Show {count} more",
  "channelsIngest.empty":
    "Nothing to pick yet. The account lists only the conversations it is a member of.",
  "channelsIngest.emptySlack":
    "Nothing to pick yet. The bot lists only the conversations it was added to (/invite the bot).",
  "channelsIngest.unreadable": "The channel's answer wasn't understood.",
  "channelsIngest.kind.space": "Space",
  "channelsIngest.kind.channel": "Channel",
  "channelsIngest.kind.private": "Private channel",
  "channelsIngest.kind.group": "Group chat",
  "channelsIngest.kind.meeting": "Meeting chat",
  "channelsIngest.kind.dm": "DM",
  "channelsIngest.kind.voice": "Voice channel",
  "channelsIngest.kind.announcement": "Announcements",
  "channelsIngest.kind.forum": "Forum",
  "channelsIngest.kinds.space": "Spaces",
  "channelsIngest.kinds.channel": "Public channels",
  "channelsIngest.kinds.private": "Private channels",
  "channelsIngest.kinds.group": "Group chats",
  "channelsIngest.kinds.meeting": "Meeting chats",
  "channelsIngest.kinds.dm": "DMs",
  "channelsIngest.kinds.voice": "Voice channels",
  "channelsIngest.kinds.announcement": "Announcement channels",
  "channelsIngest.kinds.forum": "Forums",
  "channelsIngest.members": "{count} members",
  "channelsIngest.lastActive": "active {time}",
  "channelsIngest.indexedElsewhere": "Already indexed by another connection",
  "channelsIngest.external": "{count} external",
  "channelsIngest.noHistory": "Can't read history",
  "channelsIngest.pending": "{added} to tick, {removed} to untick",
  "channelsIngest.stopWarning":
    "Unticked conversations stop being ingested. What was already stored stays.",
  "channelsIngest.discard": "Discard",
  "channelsIngest.save": "Save",
  "channelsIngest.saving": "Saving…",
  "channelsIngest.saved": "Saved: {count} ticked",
  "channelsIngest.backfillStartedOne":
    "Reading the last 90 days of the new board",
  "channelsIngest.backfillStarted":
    "Reading the last 90 days of {count} new boards",
  "channelsIngest.jira.title": "Boards",
  "channelsIngest.jira.description":
    "The boards this site's account can see. Ticked ones are brought into this organization.",
  "channelsIngest.jira.search": "Search boards",
  "channelsIngest.jira.empty": "This account can't see any board.",
  "channelsIngest.privateNote":
    "Ticked DMs and group chats are stored in this organization, where everyone who can read channels can read them.",
  "channelsIngest.owner.locked":
    "Only {name}, who connected this account, can change what it ingests. You can see what it ingests now.",
  "channelsIngest.owner.unknown":
    "Only the person who connected this account can change what it ingests. Studio doesn't know yet who that is: check again in a minute.",
  "channelsIngest.owner.you":
    "You connected this account, so only you choose what it ingests.",
  "channelsIngest.autoTick.title": "Tick new conversations automatically",
  "channelsIngest.autoTick.description":
    "The kinds this account ticks by itself the first time it sees them. Studio can't read the current setting: applying replaces it with exactly what is checked here.",
  "channelsIngest.autoTick.apply": "Apply",
  "channelsIngest.autoTick.done": "Automatic ticking updated",
  "channelsIngest.autoTick.now": "Ticked automatically now: {kinds}",
  "channelsIngest.autoTick.nowNone":
    "Nothing is ticked automatically now: new conversations wait to be ticked here.",
} as const;
