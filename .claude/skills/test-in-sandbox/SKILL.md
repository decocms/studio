---
name: test-in-sandbox
description: Run this checkout's Studio inside an agent's sandbox, without Docker, to test a change before it is merged - integration tests, browser tests, tool calls, signed-in screenshots, and a conversation with Dex on WhatsApp. Use when asked to test or QA a pull request, to show a screen of it, or to see what Dex answers with a change.
---

# Test Studio in a sandbox

For an agent that runs in a Studio sandbox. To try chats in real Freestyle VMs, or a change to the sandbox daemon, use `run-local-freestyle` on a person's machine.

```bash
git fetch --depth 1 origin pull/<number>/head && git checkout --detach FETCH_HEAD
bash .claude/skills/test-in-sandbox/studio.sh <command>
```

- The script tests the checkout it is in. What it creates outside of it is in `/tmp/studio-test`.
- Stay detached. On a branch, the sandbox commits and pushes whatever you change in the checkout every 2 minutes, a throwaway test included.
- If the pull request is older than this skill: `git fetch --depth 1 origin main && git checkout FETCH_HEAD -- .claude/skills/test-in-sandbox`.

| Command | What it does | Time |
| --- | --- | --- |
| `up` | Starts the API and the web on `http://localhost:4000`, with an empty database | 12 s, or 35 s the first time |
| `login` | Creates an account with an invented e-mail and prints its organization's slug | 1 to 4 s |
| `tool TASK_BOARD_ITEM_CREATE '{"title":"Test card"}'` | Calls a Studio tool as that account | 1 s |
| `sql "select title, status from task_board_items"` | Queries the database | 1 s |
| `shot '/{org}/tasks' board.png 'Test card'` | Opens a page signed in, waits for the text, prints the page's errors and saves the picture in `/tmp/studio-test` | 8 s, or 40 s for the first after `up` |
| `dex group 'Dex, which cards are open?'` | Writes to Dex on WhatsApp and prints what Dex sends | 8 s and the model's time |
| `integration apps/api/src/tools/channels/feed.integration.test.ts` | Runs one or more integration test files | 5 s |
| `e2e tests/task-board-drag.spec.ts` | Runs browser tests of `packages/e2e` as CI does | 30 s, or 3 minutes when it builds the web |
| `down --clean` | Stops everything and deletes `/tmp/studio-test`. Run it when you finish | 10 s |

## Talk to Dex

```bash
studio.sh up
studio.sh dex group 'Dex, which cards are open?'
studio.sh dex group 'And the oldest one?'
studio.sh dex founder 'Hi, I want a site for my bakery'
```

- `group` is a WhatsApp group in the test account's organization. `founder` is a founder's direct chat, in the organization Studio makes for their phone. The same name continues the conversation; `group2` or `founder2` starts another.
- Studio, the `dex` skill, the harness runner and the `decocms` CLI are this checkout's. The model is Claude Sonnet, as in production.
- The model needs the variable `QA_MODEL_KEY`, and each message spends its credit. When `dex` says it is missing, report the conversation as not tested. Don't look for another key.
- Dex finds in this Studio only what you put there. Create it with `tool` before you write.
- Dex answers founders by production's public instructions. To test other ones, put `prompt.md`, `skill.md` or `design.md` in `/tmp/studio-test/dex-startups` and write again. The current files are in `/app/org/home/dex-startups` when the sandbox has them.
- The last line names the thread. `sql "select kind, payload from thread_message_parts where thread_id = '<thread>' order by persisted_at, seq"` shows each step of the run.
- Answers vary. Before you call one a failure, ask again in a new conversation.

## Good to know

- Commands are usually cut after 2 minutes. An `e2e` run goes on without its command: read `/tmp/studio-test/e2e.log` until it says how many passed or failed.
- Run one command at a time. `up` and `e2e` stop whatever an earlier command started and begin with an empty database.
- While `up` runs, edits to the code show up by themselves. For a new migration, another branch or a change to the `decocms` CLI, run `up` again.
- Run browser tests only through `e2e`. The server of `up` compiles each page on the first visit, and tests that wait 5 seconds fail on it. A failed test leaves its picture in `packages/e2e/test-results/`.
- `shot` waits up to 90 s for the text, then fails and still saves the picture. Choose a text that only the loaded page has, not a menu item. One more argument is code to run before the picture: `'await page.getByText("Test card").first().click()'`.
- Page errors that `main` prints too aren't from the pull request. The `403` on `/api/_admin/me` is always there.
- Build the web only through `e2e`: `bun run build` in `apps/web` fills 8 GB of memory, and so does `bun run test` at the root.
- Stop things with `down`. `pkill -f` with a path also kills your own shell.
- Use only invented accounts and data.

## What this can't test

List these as not tested in your answer:

- What the real WhatsApp, Slack, GitHub or Jira do. The stand-ins accept everything, also what the real ones refuse.
- Production's data, connections and permissions.
- Changes to the sandbox daemon or image, a sandbox that pauses, and a run that needs a repository's checkout.
- The board's MCP app in browser tests: `e2e` builds the web without it, to fit in memory. `up` serves it.
- Files in S3: they stay on the disk here. `s3-service.integration.test.ts` and one test of `org-fs.integration.test.ts` fail, and the browser tests that need S3 are skipped. CI runs them.
- Google or GitHub sign-in, e-mails, billing, monitoring, and more than one server at a time.
