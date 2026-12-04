export const channelsSharing = {
  "channelsSharing.title": "Labels and sharing",
  "channelsSharing.visibility": "Visibility",
  "channelsSharing.internal": "Internal",
  "channelsSharing.external": "External",
  "channelsSharing.internalHint": "Only this organization reads it.",
  "channelsSharing.externalHint":
    "Share keys for one of its labels read it too.",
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
    "Kept by the channel's source. Remove it there: removed here, it comes back.",
  "channelsSharing.hubTitle": "Synced from the channels hub",
  "channelsSharing.hubDescription":
    "The hub sets this channel's visibility and its account labels, and puts them back about every 10 minutes. Change them in the hub. Labels you add here stay.",
  "channelsSharing.hubVisibility": "Set in the channels hub",
  "channelsSharing.needShare":
    'You need the "Share channels" permission to change this.',
  "channelsSharing.readBy": "Your keys that read it",
  "channelsSharing.readByNone": "None of your keys reads this conversation.",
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
  "channelsSharing.bulkHubVisibility":
    "The channels hub sets this channel's visibility; a change here would be undone.",
  "channelsSharing.bulkDone": "{count} conversations updated",
  "channelsSharing.bulkDoneOne": "1 conversation updated",
  "channelsSharing.bulkFailed":
    "{failed} of {count} could not be updated: {error}",
  "channelsSharing.bulkKept":
    "{count} labels kept by the source stayed where they were.",
  "channelsSharing.moreLabels": "+{count}",
  "channelsSharing.labelsTitle": "Labels",
  "channelsSharing.labelsDescription":
    "A label is a key with a value, such as account: acme. A share key reads the external conversations that carry one of its label values.",
  "channelsSharing.labelsEmpty":
    "No labels yet. Create a key, then its values.",
  "channelsSharing.labelsReadOnly":
    'You need the "Manage connections" permission to create or delete labels.',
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
    "Every conversation loses it, and share keys stop reading through it. This can't be undone: a label created again with the same name is a new label, and keys made for the old one won't read through it. If the channel's source still sends it, it comes back that way.",
  "channelsSharing.deleteAffectsKeys":
    "Your keys that read through it: {names}.",
  "channelsSharing.delete": "Delete",
  "channelsSharing.cancel": "Cancel",
  "channelsSharing.labelDeleted": "Label deleted",
  "channelsSharing.keysTitle": "Share keys",
  "channelsSharing.keysDescription":
    "A share key lets another organization read the external conversations that carry one of its labels, and nothing else. With sending on, it also posts to those conversations.",
  "channelsSharing.keysOwnOnly":
    "Only the keys you created are listed. Keys created by other members are not shown here.",
  "channelsSharing.keysEmpty": "You have not created a share key.",
  "channelsSharing.keysNeedShare":
    'You need the "Share channels" permission to see and create share keys.',
  "channelsSharing.newShareKey": "New share key",
  "channelsSharing.readOnly": "Read only",
  "channelsSharing.readAndSend": "Read and send",
  "channelsSharing.readsNothing": "Reads nothing: its labels were deleted",
  "channelsSharing.deletedLabel": "Deleted label",
  "channelsSharing.neverExpires": "Never expires",
  "channelsSharing.expires": "Expires {time}",
  "channelsSharing.expired": "Expired {time}",
  "channelsSharing.created": "Created {time}",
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
