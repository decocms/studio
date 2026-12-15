export const ingestionConsent = {
  "ingestionConsent.promptTitle": "Allow Studio to ingest your store's data?",
  "ingestionConsent.promptBody":
    "To watch your sales and alert you when they drop, Studio copies your store's orders and Google Analytics reports using the connections you linked. Your connections work either way. Anyone in the organization can change this in Settings › General, and we show who decided.",
  "ingestionConsent.allow": "Allow",
  "ingestionConsent.decline": "Don't allow",
  "ingestionConsent.noticeBody":
    "Studio ingests your store's orders and Google Analytics reports to power the Monitor. You can stop it at any time.",
  "ingestionConsent.noticeManage": "Manage",
  "ingestionConsent.noticeDismiss": "Dismiss",
  "ingestionConsent.settingsTitle": "Data ingestion",
  "ingestionConsent.switchTitle": "Ingest store data for the Monitor",
  "ingestionConsent.undecided": "Nobody has decided yet. Nothing is ingested.",
  "ingestionConsent.since": "On since before consent was asked.",
  "ingestionConsent.allowedBy": "Allowed by {name} on {date}",
  "ingestionConsent.stoppedBy": "Turned off by {name} on {date}",
  "ingestionConsent.formerMember": "a former member",
  "ingestionConsent.saveError": "Couldn't save the choice. Try again.",
  "ingestionConsent.stopTitle": "Stop ingesting your store's data?",
  "ingestionConsent.stopBody":
    "Studio stops copying new data and the Monitor stops alerting. Nothing is deleted and your connections keep working. If you turn it back on, data from while it was off isn't recovered.",
  "ingestionConsent.stopCancel": "Keep ingesting",
  "ingestionConsent.stopConfirm": "Stop ingestion",
} as const;
