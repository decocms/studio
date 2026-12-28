export const channels = {
  "channels.nav": "Channels",
  "channels.connect": "Connect a channel",
  "channels.addKey": "Add with a key",
  "channels.addKey.title": "Add a channel with a key",
  "channels.addKey.description":
    "Paste the channel key you were given. Its conversations show up here.",
  "channels.addKey.key": "Channel key",
  "channels.addKey.keyHint":
    "Stored encrypted and never shown again. Delete the channel to remove it.",
  "channels.addKey.submit": "Add channel",
  "channels.addKey.submitting": "Adding…",
  "channels.addKey.addedOne": "Channel added",
  "channels.addKey.added": "{count} channels added",
  "channels.emptyTitle": "No channels connected",
  "channels.emptyDescription":
    "Connect a Jira site or a deco.chat bot, or add a channel with a key you were given. Its conversations show up here.",
  "channels.emptyDescriptionNoManage":
    'Nothing is connected yet. Connecting a channel needs the "Manage channels" permission: ask an owner or admin.',
  "channels.errorTitle": "Couldn't load channels",
  "channels.notFoundTitle": "This channel isn't here",
  "channels.notFoundDescription":
    "It may have been deleted, or the link points to another organization.",
  "channels.allConnections": "All channels",
  "channels.retry": "Retry",
  "channels.back": "Back",
  "channels.lastEvent": "Last event {time}",
  "channels.neverEvent": "No events yet",
  "channels.rowMenu": "Actions",
  "channels.rotateToken": "Rotate token",
  "channels.delete": "Delete",
  "channels.cancel": "Cancel",
  "channels.form.title": "Connect a channel",
  "channels.form.description":
    "Its worker sends conversations to Studio with the token you get next.",
  "channels.form.source": "Source",
  "channels.form.ownWorker": "I run my own worker",
  "channels.form.externalId": "Account id",
  "channels.form.externalIdHint":
    "The account at the source: a phone number, a bot or workspace id.",
  "channels.form.name": "Name (optional)",
  "channels.form.submit": "Connect",
  "channels.form.submitting": "Connecting…",
  "channels.jira.formDescription":
    "Studio reads the Jira site with an Atlassian account's API token. Next you get the webhook that a Jira admin registers there.",
  "channels.jira.siteUrl": "Jira site",
  "channels.jira.email": "Atlassian account email",
  "channels.jira.apiToken": "API token",
  "channels.jira.apiTokenHint":
    "Studio reads the boards and issues this account can see.",
  "channels.jira.createToken": "Create an API token",
  "channels.jira.boardsTitle": "{name} is connected",
  "channels.jira.boardsDescription":
    "Pick the boards to bring in. Each board becomes a conversation, and each issue a thread with its comments, attachments and changes.",
  "channels.jira.backfillTitle": "Backfill",
  "channels.jira.backfillDescription":
    "Read a board's issues again, as far back as you choose. A newly picked board already gets its last 90 days.",
  "channels.jira.noBoards": "No board picked yet.",
  "channels.jira.backfillDays": "How far back",
  "channels.jira.lastDays": "Last {days} days",
  "channels.jira.backfill": "Backfill",
  "channels.jira.backfillStarted":
    "Backfill of {name} started: the last {days} days",
  "channels.jira.webhook.registerTitle": "Register the webhook of {name}",
  "channels.jira.webhook.registerDescription":
    "Once Jira calls it, you pick the boards to bring in.",
  "channels.jira.webhook.later": "Finish later",
  "channels.jira.webhook.title": "Webhook",
  "channels.jira.webhook.description":
    "Jira calls it when an issue changes. Without it, this channel isn't updated.",
  "channels.jira.webhook.waiting":
    "Waiting for Jira's first event. Commenting on any issue sends one.",
  "channels.jira.webhook.check": "Check again",
  "channels.jira.webhook.url": "Webhook URL",
  "channels.jira.webhook.secret": "Secret",
  "channels.jira.webhook.secretAdmins":
    "Only an owner or admin of this organization sees the secret.",
  "channels.jira.webhook.step1":
    "In Jira, open Settings (gear icon) → System → WebHooks. If you aren't a Jira admin, send the URL and the secret to one and come back later: this stays on the connection's page.",
  "channels.jira.webhook.step2":
    "Click “Create a WebHook” and paste the URL above.",
  "channels.jira.webhook.step3":
    "Paste the secret above in the “Secret” field.",
  "channels.jira.webhook.step4": "Under Events, tick:",
  "channels.jira.webhook.eventsIssue": "Issue: created, updated, deleted",
  "channels.jira.webhook.eventsComment": "Comment: created, updated, deleted",
  "channels.jira.webhook.eventsAttachment": "Attachment: created, deleted",
  "channels.jira.webhook.step5":
    "Save. Studio takes only deliveries signed with this secret.",
  "channels.chat.formDescription":
    "Studio receives what is sent to a deco.chat bot and reads its rooms. Next you get the webhook URL to install the bot with.",
  "channels.chat.setupTitle": "deco.chat bot",
  "channels.chat.setupDescription":
    "This channel is one bot. Each room it is installed in becomes a conversation here.",
  "channels.chat.botLabel": "Bot",
  "channels.chat.botSaved": "Saved · {id}",
  "channels.chat.botNotSaved": "Not saved yet",
  "channels.chat.readerLabel": "Reader",
  "channels.chat.readerOn": "Connected",
  "channels.chat.readerOff": "Not connected",
  "channels.chat.webhookUrl": "Webhook URL",
  "channels.chat.step1":
    "In deco.chat, add a bot to a room and paste the webhook URL above.",
  "channels.chat.step2":
    "deco.chat shows the bot's id, token and signing secret once. Paste them below.",
  "channels.chat.step3":
    "Mention the bot in the room: the room shows up here with that line.",
  "channels.chat.replaceTitle": "Replace the bot's credentials",
  "channels.chat.replaceDescription":
    "When deco.chat gives the bot a new token or signing secret, save them here.",
  "channels.chat.botId": "Bot id",
  "channels.chat.botToken": "Bot token",
  "channels.chat.signingSecret": "Signing secret",
  "channels.chat.secretHint":
    "Stored encrypted and never shown again. The secret has at least 32 characters.",
  "channels.chat.saveBot": "Save bot",
  "channels.chat.replaceBot": "Replace",
  "channels.chat.saving": "Saving…",
  "channels.chat.botSavedToast": "Bot saved",
  "channels.chat.readerTitle": "Reader",
  "channels.chat.readerDescription":
    "Studio reads each room live, as the reader sees it in deco.chat. Without a reader, a room shows only the lines sent to the bot.",
  "channels.chat.readerConnectedBy": "Connected by {name} {time}",
  "channels.chat.readerConnectedByName": "Connected by {name}",
  "channels.chat.readerConnectedAt": "Connected {time}",
  "channels.chat.readerNone": "No reader connected",
  "channels.chat.readerLinkHint":
    "Sign in to deco.chat as the person whose rooms Studio reads. The link works for 10 minutes.",
  "channels.chat.readerOpenLink": "Open the sign-in link",
  "channels.chat.connectReader": "Connect reader",
  "channels.chat.reconnectReader": "Connect another reader",
  "channels.chat.disconnectReader": "Disconnect reader",
  "channels.chat.disconnectTitle": "Disconnect the reader?",
  "channels.chat.disconnectDescription":
    "Studio forgets the reader's deco.chat login. Rooms show only the lines sent to the bot until someone connects again.",
  "channels.chat.readerDisconnected": "Reader disconnected",
  "channels.chat.repliesTitle": "Replies",
  "channels.chat.repliesDescription":
    "The agent of an automation that listens to this channel answers the lines sent to the bot. Both settings stay off until you turn them on.",
  "channels.chat.welcomeTitle": "Welcome message",
  "channels.chat.welcomeDescription":
    "Said once in a room when the bot is added to it, or on the first line it answers there.",
  "channels.chat.welcomePlaceholder":
    "Hi! Mention me or reply to one of my messages and I'll answer in the thread.",
  "channels.chat.allowlistTitle": "Only answer these email domains",
  "channels.chat.allowlistDescription":
    "The bot answers only people whose email is at one of these domains.",
  "channels.chat.allowlistModeLabel": "Who must be at these domains",
  "channels.chat.allowlistModeRoom": "Everyone in the room",
  "channels.chat.allowlistModeRoomDescription":
    "The bot answers only in rooms where every person is at one of these domains. Bots don't count, and a person's agent counts as that person.",
  "channels.chat.allowlistModeAuthor": "Whoever wrote the line",
  "channels.chat.allowlistModeAuthorDescription":
    "The bot answers a line when its author is at one of these domains, whoever else is in the room.",
  "channels.chat.allowlistRoomNoReader":
    "With more than 10 domains, Studio checks the room with the reader's login. Connect a reader first: without one, the bot answers no one.",
  "channels.chat.allowlistRoomHint":
    "Studio asks deco.chat with the bot's token (up to 10 domains), or with the reader's login when deco.chat can't say. When neither can tell, the bot doesn't answer and says why in the room, at most once a minute.",
  "channels.chat.allowlistHint":
    "Studio checks each author with the reader's deco.chat login, so the reader must be in the room. When it can't check, the bot doesn't answer.",
  "channels.chat.allowlistNoReader":
    "Connect a reader first: Studio checks each author with the reader's login. Without one, the bot answers no one.",
  "channels.chat.saveSettings": "Save settings",
  "channels.chat.settingsSaved": "Settings saved",
  "channels.token.title": "{name} is connected",
  "channels.token.rotatedTitle": "New token for {name}",
  "channels.token.description":
    "Give the channel's worker this token and Studio's address: it needs both to send what it indexes.",
  "channels.token.once":
    "This is the only time the token is shown. Closing this window discards it.",
  "channels.token.token": "Token",
  "channels.token.studioAddress": "Studio address",
  "channels.token.done": "Done",
  "channels.rotate.title": "Rotate the token for {name}?",
  "channels.rotate.description":
    "The current token stops working at once. The worker needs the new one to keep sending.",
  "channels.delete.title": "Delete {name}?",
  "channels.delete.description":
    "Everything indexed from it (conversations, people and messages) is deleted, and its token stops working.",
  "channels.deleted": "Channel deleted",
  "channels.conversations": "Conversations",
  "channels.searchConversations": "Search conversations",
  "channels.noConversations": "No conversations yet",
  "channels.noConversationsMatch": 'No conversations match "{query}"',
  "channels.loadMore": "Load more",
  "channels.loadOlder": "Load older messages",
  "channels.noMessages": "No messages yet",
  "channels.notReceiving":
    "The connected account isn't receiving this conversation",
  "channels.notReceivingSince":
    "The connected account stopped receiving this conversation {time}. It left or is disconnected, and new messages won't arrive until it's back.",
  "channels.status.receiving": "Receiving · last event {time}",
  "channels.status.waiting": "Waiting for the first event",
  "channels.status.noBoard": "No board picked yet",
  "channels.status.failing": "Sync is failing",
  "channels.count.conversations": "Conversations",
  "channels.count.messages": "Messages",
  "channels.count.people": "People",
  "channels.fact.lastEvent": "Last event",
  "channels.fact.sync": "Synced from the hub",
  "channels.fact.created": "Connected on",
  "channels.fact.kind": "Kind",
  "channels.sync.upTo": "Up to {time}",
  "channels.sync.none": "Not synced",
  "channels.sync.errorTitle": "The last sync failed",
  "channels.ingest.title": "Ingestion",
  "channels.ingest.description":
    "The channel's worker needs this address and its token to send events. Lost the token? Rotate it from the menu above.",
  "channelSkins.today": "Today",
  "channelSkins.yesterday": "Yesterday",
  "channelSkins.at": "at",
  "channelSkins.deleted": "This message was deleted",
  "channelSkins.withheld": "Content withheld",
  "channelSkins.forwarded": "Forwarded",
  "channelSkins.edited": "Edited",
  "channelSkins.editedParen": "(edited)",
  "channelSkins.thread": "Thread",
  "channelSkins.messagesOne": "1 message",
  "channelSkins.messages": "{count} messages",
  "channelSkins.open": "Open",
  "channelSkins.repliesOne": "1 reply",
  "channelSkins.replies": "{count} replies",
  "channelSkins.viewThread": "View thread",
  "channelSkins.lastReply": "Last reply {time}",
  "channelSkins.threadStarted": "Thread started {date}",
  "channelSkins.threadStartedEarlier": "Thread started earlier",
  "channels.thread.title": "Thread",
  "channels.thread.close": "Close thread",
  "channels.thread.rootMissing":
    "The first message of this thread isn't stored in Studio.",
  "channelSkins.someone": "someone",
  "channelSkins.channel": "channel",
  "channelSkins.group": "group",
  "channelSkins.unidentified": "Unidentified",
  "channelSkins.groupEvent": "Group event",
  "channelSkins.groupEventBy": "{name} · group event",
  "channelSkins.unsupported": "Unsupported message",
  "channelSkins.media.image": "Image",
  "channelSkins.media.video": "Video",
  "channelSkins.media.audio": "Audio",
  "channelSkins.media.sticker": "Sticker",
  "channelSkins.media.file": "File",
} as const;
