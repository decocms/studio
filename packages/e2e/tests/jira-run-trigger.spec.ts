/**
 * The Jira integration as a run trigger, end to end over HTTP.
 *
 * An issue that enters a Jira status with a rule, and stays there, starts an
 * agent run on that issue. Studio keeps no copy of the issue: the run hangs off a hidden anchor
 * item, and the agent works the issue through the Jira tools its run is served.
 *
 * The tenant's Jira is a local stub (`fixtures/jira-stub.ts`), pointed at by
 * the integration's `siteUrl`; every other part of the path is the real one —
 * the credential check, the board read, the webhook route, the dispatch fence.
 *
 * What this cannot cover here: the agent run itself needs a model provider, so
 * the dispatch is asserted by its OUTCOME on the anchor (see the un-delegate
 * test) rather than by a completed run.
 */

import { expect, test } from "../fixtures/test";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { connectDevDb } from "../fixtures/db";
import type { APIRequestContext } from "@playwright/test";
import type { Client } from "pg";

const JIRA_STUB_ORIGIN = `http://localhost:${process.env.JIRA_STUB_PORT ?? "4103"}`;

// The stub's fixture data, inlined: a black-box test owns the shapes it asserts.
const BOARD_ID = "1610";
const ISSUE_ID = "10001";
const ISSUE_KEY = "EX-1";
const ISSUE_SUMMARY = "Make the checkout button blue";
/** The status inside the "Em Progresso" column — a Jira column is a bucket of
 *  statuses, and a rule is keyed by the STATUS the webhook reports. */
const AUTOMATED_STATUS = "Fazendo";

interface Integration {
  id: string;
  webhookSecret: string;
  boardId: string | null;
  enabled: boolean;
}

/** Longer than the server's `JIRA_SETTLE_SECONDS` plus its clock-skew margin:
 *  by then any rule the moves could start has started. */
const SETTLED_MS = 10_000;

/** A `jira:issue_updated` payload, as Jira sends one. */
function statusChange(changelogId: string, toStatus = AUTOMATED_STATUS) {
  return {
    webhookEvent: "jira:issue_updated",
    issue: { id: ISSUE_ID, key: ISSUE_KEY },
    changelog: {
      id: changelogId,
      items: [
        { field: "assignee", toString: "Ana" },
        { field: "status", fromString: "Backlog", toString: toStatus },
      ],
    },
  };
}

/** Jira records a move before it sends the webhook; the stub has to know it,
 *  because the trigger reads the issue's history back once the card settles. */
async function moveInJira(
  api: APIRequestContext,
  changelogId: string,
  to: string,
  at = Date.now(),
): Promise<void> {
  const res = await api.post(`${JIRA_STUB_ORIGIN}/__move`, {
    data: { changelogId, to, at },
  });
  expect(res.ok()).toBe(true);
}

async function connectIntegration(
  api: APIRequestContext,
  orgSlug: string,
): Promise<Integration> {
  const { integration } = await callSelfMcpTool<{ integration: Integration }>(
    api,
    orgSlug,
    "JIRA_INTEGRATION_UPSERT",
    {
      siteUrl: JIRA_STUB_ORIGIN,
      email: "bot@example.test",
      apiToken: "stub-token",
      boardId: BOARD_ID,
      boardName: "DECO",
      enabled: true,
    },
  );
  return integration;
}

test.describe("Jira run trigger", () => {
  let db: Client;

  test.beforeAll(async () => {
    db = await connectDevDb();
  });

  test.afterAll(async () => {
    await db.end();
  });

  /** Every DB assertion is scoped to the test's own org. */
  const orgIdOf = async (orgSlug: string): Promise<string> => {
    const { rows } = await db.query<{ id: string }>(
      "select id from organization where slug = $1",
      [orgSlug],
    );
    expect(rows).toHaveLength(1);
    return rows[0].id;
  };

  test("connects to the site, and reads its board's columns by status", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;

    const integration = await connectIntegration(api, orgSlug);
    expect(integration.enabled).toBe(true);
    expect(integration.boardId).toBe(BOARD_ID);
    // The secret is the webhook's whole authentication, so it has to come back.
    expect(integration.webhookSecret).toBeTruthy();

    // The stub lists 122 boards over three pages; the one people look for is
    // on the last page, under a generated name only its project explains.
    const listBoards = (input: { query?: string }) =>
      callSelfMcpTool<{
        boards: Array<{ id: number; name: string; projectName?: string }>;
        truncated: boolean;
      }>(api, orgSlug, "JIRA_BOARDS_LIST", input);
    const all = await listBoards({});
    expect(all.boards).toHaveLength(122);
    expect(all.truncated).toBe(false);
    expect(all.boards.map((b) => b.name)).toContain("DECO");
    expect(all.boards.map((b) => b.id)).toContain(4000);

    // Found by its project name, case- and order-insensitive, which Jira's own
    // `name` filter cannot do; the query never reaches Jira.
    const found = await listBoards({ query: "alpha team x" });
    expect(found.boards.map((b) => b.id)).toEqual([4000]);
    expect(
      (await listBoards({ query: "txa" })).boards.map((b) => b.id),
    ).toEqual([4000]);
    const stub = await (await api.get(`${JIRA_STUB_ORIGIN}/__state`)).json();
    expect(stub.boardNameSearches).toBe(0);

    const { columns } = await callSelfMcpTool<{
      columns: Array<{ name: string; statuses: string[] }>;
    }>(api, orgSlug, "JIRA_BOARD_COLUMNS_LIST", { boardId: BOARD_ID });
    // Column name and status name differ, which is why rules key on the status.
    expect(columns).toContainEqual({
      name: "Em Progresso",
      statuses: [AUTOMATED_STATUS],
    });
  });

  test("a rule is an automation with a jira_transition trigger", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    await connectIntegration(api, orgSlug);
    const list = async () =>
      (
        await callSelfMcpTool<{
          automations: Array<{
            automationId: string;
            jiraStatus: string;
            from: { kind: string; statuses?: string[] };
            prompt: string | null;
            active: boolean;
            connection_id: string | null;
            conversation_id: string | null;
          }>;
        }>(api, orgSlug, "JIRA_AUTOMATION_LIST", {})
      ).automations.map(
        ({ automationId: _, connection_id: __, conversation_id, ...rule }) => {
          // Every rule watches the integration's one board.
          expect(conversation_id).toBe(`board:${BOARD_ID}`);
          return rule;
        },
      );

    expect(await list()).toEqual([]);
    const { automation } = await callSelfMcpTool<{
      automation: { automationId: string };
    }>(api, orgSlug, "JIRA_AUTOMATION_UPSERT", {
      jiraStatus: AUTOMATED_STATUS,
      prompt: "Implement it and open a pull request.",
    });
    expect(await list()).toEqual([
      {
        jiraStatus: AUTOMATED_STATUS,
        from: { kind: "any" },
        prompt: "Implement it and open a pull request.",
        active: true,
      },
    ]);
    const { automation: detail } = await callSelfMcpTool<{
      automation: {
        virtual_mcp_id: string;
        triggers: Array<{
          type: string;
          column_key: string | null;
          from: unknown;
        }>;
      };
    }>(api, orgSlug, "AUTOMATION_GET", { id: automation.automationId });
    expect(detail.virtual_mcp_id).toMatch(/^decopilot_/);
    expect(detail.triggers).toEqual([
      expect.objectContaining({
        type: "jira_transition",
        column_key: AUTOMATED_STATUS,
        from: { kind: "any" },
      }),
    ]);

    // Rewording keeps the same automation.
    await callSelfMcpTool(api, orgSlug, "JIRA_AUTOMATION_UPSERT", {
      jiraStatus: AUTOMATED_STATUS,
    });
    expect(await list()).toEqual([
      {
        jiraStatus: AUTOMATED_STATUS,
        from: { kind: "any" },
        prompt: null,
        active: true,
      },
    ]);

    // A second rule on the same status, for cards sent back to it.
    await callSelfMcpTool(api, orgSlug, "JIRA_AUTOMATION_UPSERT", {
      jiraStatus: AUTOMATED_STATUS,
      from: { kind: "later" },
      prompt: "Read why it came back and fix it.",
    });
    expect((await list()).map((a) => a.from)).toEqual([
      { kind: "any" },
      { kind: "later" },
    ]);

    // Two lists on one status may not both claim the same origin.
    await callSelfMcpTool(api, orgSlug, "JIRA_AUTOMATION_UPSERT", {
      jiraStatus: AUTOMATED_STATUS,
      from: { kind: "statuses", statuses: ["Teste"] },
    });
    await expect(
      callSelfMcpTool(api, orgSlug, "JIRA_AUTOMATION_UPSERT", {
        jiraStatus: AUTOMATED_STATUS,
        from: { kind: "statuses", statuses: ["Code Review", "teste"] },
      }),
    ).rejects.toThrow(/already answers moves from "teste"/);
    // Nor may a trigger added from the automations side.
    const { id: otherId } = await callSelfMcpTool<{ id: string }>(
      api,
      orgSlug,
      "AUTOMATION_CREATE",
      {
        name: "Another Jira automation",
        virtual_mcp_id: detail.virtual_mcp_id,
        messages: "Work the issue.",
        models: { tier: "smart" },
      },
    );
    await expect(
      callSelfMcpTool(api, orgSlug, "AUTOMATION_TRIGGER_ADD", {
        automation_id: otherId,
        type: "jira_transition",
        jira_status: AUTOMATED_STATUS,
        from: { kind: "later" },
      }),
    ).rejects.toThrow(/already answers the same origin/);
    await expect(
      callSelfMcpTool(api, orgSlug, "AUTOMATION_TRIGGER_ADD", {
        automation_id: otherId,
        type: "jira_transition",
      }),
    ).rejects.toThrow(/jira_status is required/);
    await callSelfMcpTool(api, orgSlug, "AUTOMATION_TRIGGER_ADD", {
      automation_id: otherId,
      type: "jira_transition",
      jira_status: "Code Review",
    });
    expect((await list()).map((a) => a.jiraStatus)).toEqual([
      "Code Review",
      AUTOMATED_STATUS,
      AUTOMATED_STATUS,
      AUTOMATED_STATUS,
    ]);

    // Deleting an automation takes its Jira starter with it.
    const { automations: rules } = await callSelfMcpTool<{
      automations: Array<{ automationId: string; jiraStatus: string }>;
    }>(api, orgSlug, "JIRA_AUTOMATION_LIST", {});
    for (const rule of rules.filter((r) => r.jiraStatus === AUTOMATED_STATUS)) {
      await callSelfMcpTool(api, orgSlug, "AUTOMATION_DELETE", {
        id: rule.automationId,
      });
    }
    expect((await list()).map((a) => a.jiraStatus)).toEqual(["Code Review"]);
    await expect(
      callSelfMcpTool(api, orgSlug, "AUTOMATION_GET", {
        id: automation.automationId,
      }),
    ).resolves.toEqual({ automation: null });
  });

  test("a rule answers only the origin it names", async ({ authedPage }) => {
    // Two settle windows, each waited out.
    test.setTimeout(90_000);
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const orgId = await orgIdOf(orgSlug);

    const integration = await connectIntegration(api, orgSlug);
    // Only cards arriving from an earlier column: a first implementation.
    await callSelfMcpTool(api, orgSlug, "JIRA_AUTOMATION_UPSERT", {
      jiraStatus: AUTOMATED_STATUS,
      from: { kind: "earlier" },
      prompt: "Implement it and open a pull request.",
    });
    const hook = (payload: unknown) =>
      api.post(`/api/_jira/webhook/${integration.webhookSecret}`, {
        data: payload,
      });
    const claimed = async () =>
      (
        await db.query(
          "select changelog_id from jira_trigger_claims where organization_id = $1 order by changelog_id",
          [orgId],
        )
      ).rows.map((r) => r.changelog_id);

    expect((await api.post(`${JIRA_STUB_ORIGIN}/__reset`)).ok()).toBe(true);
    // Sent back from review, which is right of it on the board: not this rule.
    await moveInJira(api, "9301", "Code Review", Date.now() - 10 * 60_000);
    await moveInJira(api, "9302", AUTOMATED_STATUS);
    expect((await hook(statusChange("9302"))).status()).toBe(202);
    await page.waitForTimeout(SETTLED_MS);
    expect(await claimed()).toEqual([]);

    // Out of the backlog, left of it: this rule. The card has to rest there
    // first, or it merely passed through on its way back.
    await moveInJira(api, "9303", "Backlog");
    await page.waitForTimeout(3_000);
    await moveInJira(api, "9304", AUTOMATED_STATUS);
    expect((await hook(statusChange("9304"))).status()).toBe(202);
    await expect
      .poll(claimed, { timeout: 30_000 })
      .toEqual([`9304:board:${BOARD_ID}`]);
  });

  test("an issue entering an automated status is claimed exactly once", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const orgId = await orgIdOf(orgSlug);

    const integration = await connectIntegration(api, orgSlug);
    await callSelfMcpTool(api, orgSlug, "JIRA_AUTOMATION_UPSERT", {
      jiraStatus: AUTOMATED_STATUS,
      prompt: "Implement it and open a pull request.",
    });

    const hook = (payload: unknown) =>
      api.post(`/api/_jira/webhook/${integration.webhookSecret}`, {
        data: payload,
      });

    expect((await api.post(`${JIRA_STUB_ORIGIN}/__reset`)).ok()).toBe(true);
    await moveInJira(api, "9001", AUTOMATED_STATUS);
    // Answered before the work: Jira times a hook out in seconds. The run
    // starts once the card has stayed put for the settle window.
    expect((await hook(statusChange("9001"))).status()).toBe(202);
    await expect
      .poll(async () => (await anchors(db, orgId)).length, { timeout: 30_000 })
      .toBe(1);

    // A redelivery of the SAME transition must not buy a second run.
    expect((await hook(statusChange("9001"))).status()).toBe(202);
    // An update that did not touch the status is not a transition at all.
    expect(
      (
        await hook({
          webhookEvent: "jira:issue_updated",
          issue: { id: ISSUE_ID, key: ISSUE_KEY },
          changelog: { id: "9002", items: [{ field: "summary" }] },
        })
      ).status(),
    ).toBe(202);
    // A status with no rule is uneventful.
    await moveInJira(api, "9003", "Teste");
    expect((await hook(statusChange("9003", "Teste"))).status()).toBe(202);
    await page.waitForTimeout(SETTLED_MS);

    const [anchor] = await anchors(db, orgId);
    expect(anchor.title).toBe(`${ISSUE_KEY}: ${ISSUE_SUMMARY}`);
    // Read off the issue, so the trigger really went to the site.
    expect(anchor.external_url).toBe(`${JIRA_STUB_ORIGIN}/browse/${ISSUE_KEY}`);
    expect(anchor.external_key).toBe(ISSUE_KEY);

    const claims = await db.query(
      "select changelog_id from jira_trigger_claims where organization_id = $1",
      [orgId],
    );
    // One claim per move per watched board.
    expect(claims.rows.map((r) => r.changelog_id)).toEqual([
      `9001:board:${BOARD_ID}`,
    ]);

    const links = await db.query(
      "select jira_issue_key from task_board_item_jira_links where organization_id = $1",
      [orgId],
    );
    expect(links.rows).toEqual([{ jira_issue_key: ISSUE_KEY }]);

    // The anchor carries a run; it is not work the board shows.
    const { items } = await callSelfMcpTool<{ items: Array<{ id: string }> }>(
      api,
      orgSlug,
      "TASK_BOARD_ITEM_LIST",
      {},
    );
    expect(items.map((i) => i.id)).not.toContain(anchor.id);

    // No model provider in this org, so the dispatch fails — and a failed
    // dispatch must leave the anchor unowned rather than assigned to an agent
    // that will never run.
    expect(anchor.assignee_id).toBeNull();
  });

  test("a card dropped in a column and straight back starts nothing", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const orgId = await orgIdOf(orgSlug);

    const integration = await connectIntegration(api, orgSlug);
    for (const jiraStatus of [AUTOMATED_STATUS, "Code Review"]) {
      await callSelfMcpTool(api, orgSlug, "JIRA_AUTOMATION_UPSERT", {
        jiraStatus,
        prompt: `Work the card in ${jiraStatus}.`,
      });
    }
    const hook = (payload: unknown) =>
      api.post(`/api/_jira/webhook/${integration.webhookSecret}`, {
        data: payload,
      });

    expect((await api.post(`${JIRA_STUB_ORIGIN}/__reset`)).ok()).toBe(true);
    // The card has long been in the implementing column…
    await moveInJira(api, "9201", AUTOMATED_STATUS, Date.now() - 10 * 60_000);
    // …when someone drops it in review by mistake and drags it straight back.
    await moveInJira(api, "9202", "Code Review");
    expect((await hook(statusChange("9202", "Code Review"))).status()).toBe(
      202,
    );
    await moveInJira(api, "9203", AUTOMATED_STATUS);
    expect((await hook(statusChange("9203"))).status()).toBe(202);
    await page.waitForTimeout(SETTLED_MS);

    // The drop was superseded, and the card went back where it rested: no
    // run in either column, so nothing superseded the one it was waiting on.
    const claims = await db.query(
      "select changelog_id from jira_trigger_claims where organization_id = $1",
      [orgId],
    );
    expect(claims.rows).toEqual([]);
    expect(await anchors(db, orgId)).toEqual([]);
  });

  test("a run by hand fires the automation on the issue", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const orgId = await orgIdOf(orgSlug);
    await connectIntegration(api, orgSlug);
    const { automation } = await callSelfMcpTool<{
      automation: { automationId: string };
    }>(api, orgSlug, "JIRA_AUTOMATION_UPSERT", {
      jiraStatus: AUTOMATED_STATUS,
      prompt: "Implement it and open a pull request.",
    });

    await expect(
      callSelfMcpTool(api, orgSlug, "JIRA_RUN_START", {
        automationId: "auto_not_here",
        issueKey: ISSUE_KEY,
      }),
    ).rejects.toThrow(/Automation not found/);

    // Switched off, it no longer fires on moves; a run by hand still runs.
    await callSelfMcpTool(api, orgSlug, "AUTOMATION_UPDATE", {
      id: automation.automationId,
      active: false,
    });
    const result = await callSelfMcpTool<{
      started: Array<{ issueKey: string; issueUrl: string }>;
      failed: Array<{ issueKey: string; error: string }>;
      unreadable: string[];
    }>(api, orgSlug, "JIRA_RUN_START", {
      automationId: automation.automationId,
      issueKey: `${ISSUE_KEY}, EX-404, not-a-key`,
    });
    expect(result.unreadable).toEqual(["not-a-key"]);
    expect(result.failed.map((f) => f.issueKey)).toEqual(["EX-404", ISSUE_KEY]);
    // No sandbox here, so the dispatch is refused — and the refusal reaches
    // the caller instead of disappearing into a queued fire.
    expect(result.failed[1]?.error).toMatch(/hosted sandbox/);
    expect(result.started).toEqual([]);

    // The fire workflow made the issue's anchor and left it unowned; no move
    // was claimed.
    const [anchor] = await anchors(db, orgId);
    expect(anchor?.external_key).toBe(ISSUE_KEY);
    expect(anchor?.assignee_id).toBeNull();
    const claims = await db.query(
      "select 1 from jira_trigger_claims where organization_id = $1",
      [orgId],
    );
    expect(claims.rows).toEqual([]);
  });

  test("an unknown webhook secret is refused", async ({ authedPage }) => {
    const { page } = authedPage;
    const res = await page
      .context()
      .request.post("/api/_jira/webhook/not-a-real-secret", {
        data: statusChange("9100"),
      });
    expect(res.status()).toBe(404);
  });

  /** The download route's only authentication is the signed grant its tool
   *  mints, so anything else must fail closed. */
  test("the attachment route refuses a token it did not mint", async ({
    authedPage,
  }) => {
    const request = authedPage.page.context().request;
    for (const token of [
      "garbage",
      "abc.def",
      Buffer.from(
        JSON.stringify({
          organizationId: "org_someone_else",
          attachmentId: "77001",
          expiresAt: Date.now() + 60_000,
        }),
      ).toString("base64url") + ".forged",
    ]) {
      const res = await request.get(`/api/_jira/attachments/${token}`);
      expect(res.status()).toBe(404);
    }
  });
});

/** The org's Jira run anchors — hidden items, so they are read from the DB. */
async function anchors(
  db: Client,
  organizationId: string,
): Promise<
  Array<{
    id: string;
    title: string;
    assignee_id: string | null;
    external_key: string | null;
    external_url: string | null;
  }>
> {
  const { rows } = await db.query(
    "select id, title, assignee_id, external_key, external_url from task_board_items where organization_id = $1 and source = 'jira'",
    [organizationId],
  );
  return rows;
}
