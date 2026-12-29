export const channelsSharing = {
  "channelsSharing.title": "Labels and sharing",
  "channelsSharing.visibility": "Visibility",
  "channelsSharing.internal": "Internal",
  "channelsSharing.external": "External",
  "channelsSharing.internalHint": "Only this organization reads it.",
  "channelsSharing.internalByDefault":
    "Nobody chose this, so a label rule can share it. Press Internal to keep it internal.",
  "channelsSharing.externalHint":
    "Share keys for one of its labels read it too.",
  "channelsSharing.externalByRuleHint":
    "A label rule shares it: share keys for the rule's label read it too.",
  "channelsSharing.shareAllLabels": "Share through its other labels too",
  "channelsSharing.externalNoLabels":
    "External, but without a label no share key reads it.",
  "channelsSharing.internalWithLabels":
    "Its labels have no effect while it is internal.",
  "channelsSharing.labels": "Labels",
  "channelsSharing.noLabels": "No labels",
  "channelsSharing.addLabel": "Add label",
  "channelsSharing.removeLabel": "Remove {label}",
  "channelsSharing.searchLabels": "Search labels",
  "channelsSharing.noLabelsMatch": "No label matches",
  "channelsSharing.noLabelsYet": "This organization has no labels yet.",
  "channelsSharing.manageLabels": "Manage labels",
  "channelsSharing.keptBySource":
    "Kept by the channel's source or a label rule. Change it there: removed here, it comes back.",
  "channelsSharing.needShare":
    'You need the "Share channels" permission to change this.',
  "channelsSharing.readBy": "Share keys that read it",
  "channelsSharing.readByNone": "No share key reads this conversation.",
  "channelsSharing.panel": "Sharing",
  "channelsSharing.closePanel": "Close",
  "channelsSharing.saved": "Saved",
  "channelsSharing.filter": "Filter",
  "channelsSharing.filterAll": "All",
  "channelsSharing.clearFilters": "Clear filters",
  "channelsSharing.noConversationsFiltered":
    "No conversations match these filters",
  "channelsSharing.select": "Select conversations",
  "channelsSharing.selectAll": "Select all loaded",
  "channelsSharing.selectRow": "Select {name}",
  "channelsSharing.selected": "{count} selected",
  "channelsSharing.selectedOne": "1 selected",
  "channelsSharing.cancelSelection": "Cancel",
  "channelsSharing.makeExternal": "Make external",
  "channelsSharing.makeInternal": "Make internal",
  "channelsSharing.bulkLabels": "Labels",
  "channelsSharing.bulkApply": "Apply to {count}",
  "channelsSharing.bulkDone": "{count} conversations updated",
  "channelsSharing.bulkDoneOne": "1 conversation updated",
  "channelsSharing.bulkFailed":
    "{failed} of {count} could not be updated: {error}",
  "channelsSharing.bulkKept":
    "{count} labels kept by the source or a rule stayed where they were.",
  "channelsSharing.moreLabels": "+{count}",
  "channelsSharing.labelsTitle": "Labels",
  "channelsSharing.labelsDescription":
    "A label is a key with a value, such as account: acme. A share key reads the external conversations that carry one of its label values.",
  "channelsSharing.labelsEmpty":
    "No labels yet. Create a key, then its values.",
  "channelsSharing.labelsReadOnly":
    'You need the "Manage channels" permission to create or delete labels.',
  "channelsSharing.newKey": "New key",
  "channelsSharing.keyPlaceholder": "Key, such as account",
  "channelsSharing.valuePlaceholder": "First value (optional)",
  "channelsSharing.addValuePlaceholder": "New value",
  "channelsSharing.add": "Add",
  "channelsSharing.valuesCount": "{count} values",
  "channelsSharing.valuesCountOne": "1 value",
  "channelsSharing.deleteKey": "Delete key",
  "channelsSharing.deleteValue": "Delete {label}",
  "channelsSharing.deleteKeyTitle":
    "Delete the key {key} and its {count} values?",
  "channelsSharing.deleteValueTitle": "Delete the label {label}?",
  "channelsSharing.deleteConsequence":
    "Every conversation loses it, and share keys stop reading through it. This can't be undone: a label created again with the same name is a new label, and keys made for the old one won't read through it. Label rules that give it are deleted. If the channel's source still sends it, it comes back that way.",
  "channelsSharing.deleteAffectsKeys":
    "Share keys that read through it: {names}.",
  "channelsSharing.delete": "Delete",
  "channelsSharing.cancel": "Cancel",
  "channelsSharing.labelDeleted": "Label deleted",
  "channelsSharing.rules.title": "Label rules",
  "channelsSharing.rules.description":
    "Label and share conversations by who takes part in them. Whoever has a share key for the label reads the whole conversation. Works on channels that report their participants.",
  "channelsSharing.rules.empty": "No rules yet.",
  "channelsSharing.rules.new": "New rule",
  "channelsSharing.rules.edit": "Edit the rule for {value}",
  "channelsSharing.rules.delete": "Delete the rule for {value}",
  "channelsSharing.rules.editTitle": "Edit rule",
  "channelsSharing.rules.formDescription":
    "Applies to new conversations and to the ones already here, now or when the channel reports who takes part. Conversations marked internal by hand stay internal, but one marked before label rules existed may not be recognized.",
  "channelsSharing.rules.participant": "When someone taking part has",
  "channelsSharing.rules.domain": "An email at the domain",
  "channelsSharing.rules.email": "The email",
  "channelsSharing.rules.domainHint":
    "Exactly this domain: a subdomain needs its own rule.",
  "channelsSharing.rules.label": "Give the label and share",
  "channelsSharing.rules.pickLabel": "Pick a label",
  "channelsSharing.rules.save": "Save rule",
  "channelsSharing.rules.confirmOne":
    "This shares 1 conversation already here with whoever has a share key for the label:",
  "channelsSharing.rules.confirm":
    "This shares {count} conversations already here with whoever has a share key for the label:",
  "channelsSharing.rules.more": "and {count} more",
  "channelsSharing.rules.trust": "Trust the participants this channel reports",
  "channelsSharing.rules.trustHint":
    "Rules only work with this on. Studio doesn't check who takes part: anyone the channel reports counts, and on some channels anyone can add a person. Turn it on only if the source verifies them. A conversation the channel reports later is shared without asking.",
  "channelsSharing.rules.untrusted":
    "These rules don't share anything until this is on.",
  "channelsSharing.rules.trustTitle": "Share these conversations?",
  "channelsSharing.rules.trustAndShare": "Share and turn on",
  "channelsSharing.rules.shares": "Latest conversations shared by rules",
  "channelsSharing.rules.share": "{label}, by the rule for {rule}, {when}",
  "channelsSharing.rules.emailHint":
    "Exactly this address: ana+work@example.com is another one.",
  "channelsSharing.rules.saveAndShare": "Share and save",
  "channelsSharing.rules.saving": "Saving…",
  "channelsSharing.rules.saved": "Rule saved",
  "channelsSharing.rules.deleted": "Rule deleted",
  "channelsSharing.rules.deleteTitle": "Delete the rule for {value}?",
  "channelsSharing.rules.deleteConsequence":
    "Conversations that have {label} only because of this rule lose it, and share keys stop reading them. Labels and visibility someone set by hand stay.",
  "channelsSharing.keysTitle": "Share keys",
  "channelsSharing.keysDescription":
    "A share key lets another organization read the external conversations that carry one of its labels, and nothing else. With sending on, it also posts to those conversations.",
  "channelsSharing.keysOwnOnly":
    "Every share key of this organization is listed, whoever created it. Anyone with permission to share channels can revoke them.",
  "channelsSharing.keysEmpty": "This organization has no share keys yet.",
  "channelsSharing.keysNeedShare":
    'You need the "Share channels" permission to see and create share keys.',
  "channelsSharing.newShareKey": "New share key",
  "channelsSharing.readOnly": "Read only",
  "channelsSharing.readAndSend": "Read and send",
  "channelsSharing.events": "Starts automations",
  "channelsSharing.readsNothing": "Reads nothing: its labels were deleted",
  "channelsSharing.deletedLabel": "Deleted label",
  "channelsSharing.neverExpires": "Never expires",
  "channelsSharing.expires": "Expires {time}",
  "channelsSharing.expired": "Expired {time}",
  "channelsSharing.createdBy": "Created by {name}",
  "channelsSharing.unknownMember": "an unknown member",
  "channelsSharing.revoke": "Revoke",
  "channelsSharing.revokeTitle": "Revoke the key {name}?",
  "channelsSharing.revokeDescription":
    "It stops reading and sending at once. Whoever uses it loses access, and it can't be restored.",
  "channelsSharing.revoked": "Key revoked",
  "channelsSharing.form.title": "New share key",
  "channelsSharing.form.description":
    "Another organization uses it to read the external conversations that carry one of the labels you pick.",
  "channelsSharing.form.name": "Name",
  "channelsSharing.form.namePlaceholder": "Who it is for",
  "channelsSharing.form.labels": "Reads conversations labeled",
  "channelsSharing.form.labelsHint":
    "Any of the picked labels is enough. Internal conversations are never read.",
  "channelsSharing.form.noLabels":
    "Create a label first: a key reads through labels.",
  "channelsSharing.form.access": "Access",
  "channelsSharing.form.readOnlyHint": "Reads conversations and messages.",
  "channelsSharing.form.readAndSendHint":
    "Also posts messages to those conversations. They go out as the channel's bot, recorded under your name.",
  "channelsSharing.form.events": "Start their automations",
  "channelsSharing.form.eventsHint":
    "New messages in those conversations also start the channel message automations of the organization that adds the key.",
  "channelsSharing.form.expiry": "Expires",
  "channelsSharing.form.days": "In {count} days",
  "channelsSharing.form.year": "In 1 year",
  "channelsSharing.form.never": "Never",
  "channelsSharing.form.submit": "Create key",
  "channelsSharing.form.submitting": "Creating…",
  "channelsSharing.once.title": "Key {name} created",
  "channelsSharing.once.description":
    "Send the key and Studio's address to the organization that will use it.",
  "channelsSharing.once.warning":
    "This is the only time the key is shown. Closing this window discards it.",
  "channelsSharing.once.key": "Key",
  "channelsSharing.once.address": "Studio address",
  "channelsSharing.once.done": "Done",
} as const;
