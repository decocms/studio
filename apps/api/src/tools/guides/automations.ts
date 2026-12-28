import type { GuidePrompt, GuideResource } from "./index";

export const prompts: GuidePrompt[] = [
  {
    name: "automations-create",
    title: "Create Automations",
    description:
      "Set up a background workflow that runs on a schedule, event, or webhook.",
    text: `# Create automation

Goal: create a background workflow that runs the right agent with the correct trigger model.

Read docs://automations.md for trigger types and workflow patterns. Read docs://platform.md if you need context on how automations relate to agents.

Recommended tool order:
1. Use COLLECTION_VIRTUAL_MCP_LIST or COLLECTION_VIRTUAL_MCP_GET to identify the agent that should run — its id is the \`virtual_mcp_id\` for AUTOMATION_CREATE.
2. If the trigger type or payload is unclear, ask the user.
3. Use AUTOMATION_CREATE with a clear title, description, and \`virtual_mcp_id\`.
4. Use AUTOMATION_TRIGGER_ADD to attach the schedule, event trigger, or webhook.
5. Use AUTOMATION_GET to verify the saved automation and trigger state.
6. Optionally use AUTOMATION_RUN to test the automation when appropriate.

Checks:
- Match the trigger type to the user's intent: schedule, event, or webhook.
- Confirm cron expressions and event names before saving them.
- Make sure the selected agent has the required connections and tools.
- If a manual test is safe, run it and report the result.
`,
  },
  {
    name: "automations-update",
    title: "Update Automations",
    description: "Change an automation's triggers, agent, or configuration.",
    text: `# Update automation

Goal: change an automation's configuration safely and verify the final behavior.

Read docs://automations.md for trigger semantics and design patterns.

Recommended tool order:
1. Use AUTOMATION_LIST or AUTOMATION_GET to locate the automation.
2. Use COLLECTION_VIRTUAL_MCP_GET if you need to confirm the assigned agent context (the automation's \`virtual_mcp_id\`).
3. Ask the user if the requested trigger or behavior change is not exact.
4. Use AUTOMATION_UPDATE for metadata changes (the assigned agent is immutable; create a new automation if you need a different one).
5. Use AUTOMATION_TRIGGER_ADD then AUTOMATION_TRIGGER_REMOVE if the trigger itself must change (add before remove so the automation is never left untriggered if the add fails).
6. Use AUTOMATION_GET to confirm the final state.
7. Optionally use AUTOMATION_RUN to validate the updated workflow.

Checks:
- Treat trigger changes as consequential because they alter future executions.
- Be explicit about whether an old trigger is being replaced or removed.
- If the workflow is testable, validate it after the change.
`,
  },
];

export const resources: GuideResource[] = [
  {
    name: "automations",
    uri: "docs://automations.md",
    description:
      "Automation trigger types, common patterns, and validation guidance.",
    text: `# Automations

## Purpose

Automations run agents in the background when a trigger fires. They are useful for recurring, event-driven, or webhook-driven workflows.

## Trigger types

### Schedule
- Use cron for recurring jobs.
- Good for daily summaries, regular syncs, and cleanup tasks.
- Validate the schedule before saving.

### Event
- Use when a connection or system emits a known event type.
- Good for reacting to new records, messages, or state changes.
- Be explicit about the event name and expected payload.

### Webhook
- Use when an external system should trigger the automation directly.
- Good for integrations that can POST to a URL.
- Confirm the caller and expected payload shape.
- AUTOMATION_TRIGGER_ADD with \`type: "webhook"\` returns a one-time \`webhook.url\` and \`webhook.token\` — the token is shown once and must be stored by the caller. Use AUTOMATION_TRIGGER_ROTATE_TOKEN to revoke the old token and issue a new one.
- Senders POST JSON to the URL with either \`Authorization: Bearer <token>\` or path-embedded token at \`<url>/<token>\`. The body is forwarded to the automation as untrusted input.

## Calling a tool directly (no agent)

An automation that only needs to call one tool on a connection does not need an agent run. Pass \`tool_call: { connection_id, tool, arguments }\` to AUTOMATION_CREATE instead of \`messages\`: when a trigger fires, Studio calls that tool itself as the automation's creator, with no LLM and no tokens.
- \`virtual_mcp_id\` is still required (it scopes the automation to a project).
- \`tool_call\` and \`messages\` are mutually exclusive, and so are their updates: AUTOMATION_UPDATE can change \`tool_call\` of a tool-call automation, but switching between the two means creating a new automation.
- Whoever saves a \`tool_call\` must be allowed to call that tool on that connection, because a fire runs it with the creator's authority; only the creator can change it later.
- The connection must belong to the organization; \`arguments\` is a JSON object of at most 16 KB, fixed at save time (a trigger's payload is not forwarded).
- Each fire is recorded as a run with no messages: completed when the tool succeeds, failed (with the tool's error) when it returns an error or times out. It is not retried.
- If the creator leaves the organization, or the connection is deleted, the automation is deactivated, as for agent runs; an inactive connection is a failed run.

## Common patterns

### Daily report
1. Create or choose an agent that can gather the relevant data.
2. Create the automation.
3. Add a cron trigger.
4. Run a manual test if safe.

### Event-driven triage
1. Identify the event source and type.
2. Create the automation with the right agent.
3. Attach the event trigger.
4. Verify the agent can handle the event context.

### Webhook workflow
1. Create the automation.
2. Add a webhook trigger.
3. Share the webhook URL with the external system.
4. Validate with a controlled test call.

## Operational guidance

- The agent used by the automation must already have the required capabilities.
- Trigger edits can have delayed but significant effects, so validate carefully.
- Prefer focused automations over one automation doing many unrelated jobs.
`,
  },
];
