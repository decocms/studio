/**
 * The Jira channel's issue_transitioned trigger, end to end over HTTP.
 *
 * An issue that enters a Jira status an `issue_transitioned` trigger on the
 * site's channel connection names, and stays there, starts an agent run on
 * that issue. Studio keeps no copy of the issue for the run: it hangs off a
 * hidden anchor item, and the agent works the issue through the Jira tools
 * its run is served.
 *
 * The tenant's Jira is a local stub (`fixtures/jira-stub.ts`), pointed at by
 * the connection's site URL; every other part of the path is the real one:
 * the credential check, the signed native webhook route, the board selection
 * it unlocks, the settle wait and the dispatch fence.
 *
 * What this cannot cover here: the agent run itself needs a model provider, so
 * the dispatch is asserted by its OUTCOME on the anchor (see the un-delegate
 * test) rather than by a completed run.
 */

import { createHmac } from "node:crypto";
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
/** The status inside the "Em Progresso" column: a Jira column is a bucket of
 *  statuses, and a trigger names the STATUS. */
const AUTOMATED_STATUS = "Fazendo";

/** Longer than the server's `JIRA_SETTLE_SECONDS` plus its clock-skew margin:
 *  by then any trigger the moves could start has started. */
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

interface JiraChannel {
  orgId: string;
  connectionId: string;
  /** Posts a delivery to the connection's webhook, signed as Jira does. */
  hook: (payload: unknown) => ReturnType<APIRequestContext["post"]>;
}

/** Channels on, the stub site connected as a channel, its webhook called once
 *  and then its board picked. */
async function connectJira(
  api: APIRequestContext,
  orgSlug: string,
): Promise<JiraChannel> {
  const { id: orgId } = await callSelfMcpTool<{ id: string }>(
    api,
    orgSlug,
    "ORGANIZATION_GET",
    {},
  );
  await callSelfMcpTool(api, orgSlug, "ORGANIZATION_SETTINGS_UPDATE", {
    organizationId: orgId,
    flags: { channels_enabled: true },
  });
  const { connection } = await callSelfMcpTool<{
    connection: { id: string };
  }>(api, orgSlug, "CHANNELS_CONNECTION_CREATE", {
    source: "jira",
    credentials: {
      site_url: JIRA_STUB_ORIGIN,
      email: "bot@example.test",
      api_token: "stub-token",
    },
  });
  const webhook = await setup<{
    webhook_url: string;
    signing_secret: string | null;
  }>(api, orgSlug, connection.id, "webhook_setup");
  const secret = webhook.signing_secret ?? "";
  const path = new URL(webhook.webhook_url).pathname;
  const hook: JiraChannel["hook"] = (payload) => {
    const body = JSON.stringify(payload);
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    return api.post(path, {
      data: body,
      headers: {
        "content-type": "application/json",
        "x-hub-signature": `sha256=${signature}`,
      },
    });
  };

  const pickBoard = () =>
    setup(api, orgSlug, connection.id, "save_board_selection", {
      board_ids: [BOARD_ID],
    });
  await expect(pickBoard()).rejects.toThrow(/hasn't called/);
  const comment = {
    webhookEvent: "comment_created",
    issue: { id: ISSUE_ID, key: ISSUE_KEY },
    comment: { id: "1" },
  };
  expect((await hook(comment)).ok()).toBe(true);
  await pickBoard();
  return { orgId, connectionId: connection.id, hook };
}

/** A setup action of the connection (CHANNELS_ACTION_CALL). */
async function setup<T = unknown>(
  api: APIRequestContext,
  orgSlug: string,
  connectionId: string,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const { result } = await callSelfMcpTool<{ result: T }>(
    api,
    orgSlug,
    "CHANNELS_ACTION_CALL",
    { connection_id: connectionId, tool, arguments: args },
  );
  return result;
}

/** An automation on the Super Agent with an issue_transitioned trigger. */
async function addRule(
  api: APIRequestContext,
  orgSlug: string,
  jira: JiraChannel,
  params: Record<string, unknown>,
): Promise<{ automationId: string; triggerId: string }> {
  const { id: automationId } = await callSelfMcpTool<{ id: string }>(
    api,
    orgSlug,
    "AUTOMATION_CREATE",
    {
      name: `Jira: ${String(params.to_status ?? "any status")}`,
      virtual_mcp_id: `decopilot_${jira.orgId}`,
      messages: "Implement it and open a pull request.",
      models: { tier: "smart" },
      active: true,
    },
  );
  const { id: triggerId } = await callSelfMcpTool<{ id: string }>(
    api,
    orgSlug,
    "AUTOMATION_TRIGGER_ADD",
    {
      automation_id: automationId,
      type: "channel_trigger",
      connection_id: jira.connectionId,
      event_type: "issue_transitioned",
      params,
    },
  );
  return { automationId, triggerId };
}

test.describe("Jira run trigger", () => {
  // One stub process holds one issue's history, and the tests reset and move
  // it. In parallel, one test's `/__reset` wipes the moves another is waiting
  // to settle on, so the file runs its tests one after another.
  test.describe.configure({ mode: "default" });
  let db: Client;

  test.beforeAll(async () => {
    db = await connectDevDb();
  });

  test.afterAll(async () => {
    await db.end();
  });

  const claimed = async (orgId: string) =>
    (
      await db.query(
        "select changelog_id from jira_trigger_claims where organization_id = $1 order by changelog_id",
        [orgId],
      )
    ).rows.map((r) => r.changelog_id);

  test("connects the site as a channel: its boards, its statuses and its webhook", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const jira = await connectJira(api, orgSlug);

    // The stub lists 122 boards over three pages; the picked one is selected.
    const { boards, truncated } = await setup<{
      boards: Array<{ id: string; selected: boolean }>;
      truncated: boolean;
    }>(api, orgSlug, jira.connectionId, "list_boards", { refresh: true });
    expect(boards).toHaveLength(122);
    expect(truncated).toBe(false);
    expect(boards.filter((b) => b.selected).map((b) => b.id)).toEqual([
      BOARD_ID,
    ]);

    // Column name and status name differ, which is why triggers name the
    // status.
    const { result } = await callSelfMcpTool<{
      result: {
        boards: Array<{
          conversation_id: string;
          columns: Array<{ name: string; statuses: string[] }>;
        }>;
      };
    }>(api, orgSlug, "CHANNELS_ACTION_SEND", {
      connection_id: jira.connectionId,
      tool: "list_statuses",
      arguments: {},
    });
    expect(result.boards.map((b) => b.conversation_id)).toEqual([
      `board:${BOARD_ID}`,
    ]);
    expect(result.boards[0]?.columns).toContainEqual({
      name: "Em Progresso",
      statuses: [AUTOMATED_STATUS],
    });

    const webhook = await setup<{
      webhook_url: string;
      signing_secret: string | null;
    }>(api, orgSlug, jira.connectionId, "webhook_setup");
    expect(new URL(webhook.webhook_url).pathname).toBe(
      `/api/_channels/native/jira/${jira.connectionId}/webhook`,
    );
    expect(webhook.signing_secret).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a status takes one trigger per origin, and the old trigger types are gone", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const jira = await connectJira(api, orgSlug);

    const { automationId } = await addRule(api, orgSlug, jira, {
      to_status: AUTOMATED_STATUS,
    });
    const { automation: detail } = await callSelfMcpTool<{
      automation: {
        triggers: Array<{
          type: string;
          connection_id: string | null;
          event_type: string | null;
          params: unknown;
        }>;
      };
    }>(api, orgSlug, "AUTOMATION_GET", { id: automationId });
    expect(detail.triggers).toEqual([
      expect.objectContaining({
        type: "channel_trigger",
        connection_id: jira.connectionId,
        event_type: "issue_transitioned",
        params: { to_status: AUTOMATED_STATUS },
      }),
    ]);

    // A second trigger for cards sent back, and two lists that may not both
    // claim the same origin.
    await addRule(api, orgSlug, jira, {
      to_status: AUTOMATED_STATUS,
      from: { kind: "later" },
    });
    await expect(
      addRule(api, orgSlug, jira, {
        to_status: AUTOMATED_STATUS,
        from: { kind: "later" },
      }),
    ).rejects.toThrow(/already answers the same origin/);
    await addRule(api, orgSlug, jira, {
      to_status: AUTOMATED_STATUS,
      from: { kind: "statuses", statuses: ["Teste"] },
    });
    await expect(
      addRule(api, orgSlug, jira, {
        to_status: AUTOMATED_STATUS,
        from: { kind: "statuses", statuses: ["Code Review", "teste"] },
      }),
    ).rejects.toThrow(/already answers moves from "teste"/);

    for (const type of ["jira_transition", "channel_message"]) {
      await expect(
        callSelfMcpTool(api, orgSlug, "AUTOMATION_TRIGGER_ADD", {
          automation_id: automationId,
          type,
        }),
      ).rejects.toThrow();
    }

    // Deleting an automation takes its trigger with it.
    await callSelfMcpTool(api, orgSlug, "AUTOMATION_DELETE", {
      id: automationId,
    });
    await expect(
      callSelfMcpTool(api, orgSlug, "AUTOMATION_GET", { id: automationId }),
    ).resolves.toEqual({ automation: null });
  });

  test("a trigger answers only the origin it names", async ({ authedPage }) => {
    // Two settle windows, each waited out.
    test.setTimeout(90_000);
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const jira = await connectJira(api, orgSlug);
    // Only cards arriving from an earlier column: a first implementation.
    await addRule(api, orgSlug, jira, {
      to_status: AUTOMATED_STATUS,
      from: { kind: "earlier" },
    });

    expect((await api.post(`${JIRA_STUB_ORIGIN}/__reset`)).ok()).toBe(true);
    // Sent back from review, which is right of it on the board: not this one.
    await moveInJira(api, "9301", "Code Review", Date.now() - 10 * 60_000);
    await moveInJira(api, "9302", AUTOMATED_STATUS);
    expect((await jira.hook(statusChange("9302"))).ok()).toBe(true);
    await page.waitForTimeout(SETTLED_MS);
    expect(await claimed(jira.orgId)).toEqual([]);

    // Out of the backlog, left of it: this one. The card has to rest there
    // first, or it merely passed through on its way back.
    await moveInJira(api, "9303", "Backlog");
    await page.waitForTimeout(3_000);
    await moveInJira(api, "9304", AUTOMATED_STATUS);
    expect((await jira.hook(statusChange("9304"))).ok()).toBe(true);
    await expect
      .poll(() => claimed(jira.orgId), { timeout: 30_000 })
      .toEqual(["9304"]);
  });

  test("an issue entering an automated status is claimed exactly once", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const jira = await connectJira(api, orgSlug);
    await addRule(api, orgSlug, jira, { to_status: AUTOMATED_STATUS });

    expect((await api.post(`${JIRA_STUB_ORIGIN}/__reset`)).ok()).toBe(true);
    await moveInJira(api, "9001", AUTOMATED_STATUS);
    // Answered before the work: Jira times a hook out in seconds. The run
    // starts once the card has stayed put for the settle window.
    expect((await jira.hook(statusChange("9001"))).ok()).toBe(true);
    await expect
      .poll(async () => (await anchors(db, jira.orgId)).length, {
        timeout: 30_000,
      })
      .toBe(1);

    // A redelivery of the SAME transition must not buy a second run.
    expect((await jira.hook(statusChange("9001"))).ok()).toBe(true);
    // An update that did not touch the status is not a transition at all.
    expect(
      (
        await jira.hook({
          webhookEvent: "jira:issue_updated",
          issue: { id: ISSUE_ID, key: ISSUE_KEY },
          changelog: { id: "9002", items: [{ field: "summary" }] },
        })
      ).ok(),
    ).toBe(true);
    // A status with no trigger is uneventful.
    await moveInJira(api, "9003", "Teste");
    expect((await jira.hook(statusChange("9003", "Teste"))).ok()).toBe(true);
    await page.waitForTimeout(SETTLED_MS);

    const [anchor] = await anchors(db, jira.orgId);
    expect(anchor.title).toBe(`${ISSUE_KEY}: ${ISSUE_SUMMARY}`);
    // Read off the issue, so the trigger really went to the site.
    expect(anchor.external_url).toBe(`${JIRA_STUB_ORIGIN}/browse/${ISSUE_KEY}`);
    expect(anchor.external_key).toBe(ISSUE_KEY);
    expect(await claimed(jira.orgId)).toEqual(["9001"]);

    const links = await db.query(
      "select jira_issue_key from task_board_item_jira_links where organization_id = $1",
      [jira.orgId],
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

    // No model provider in this org, so the dispatch fails, and a failed
    // dispatch must leave the anchor unowned rather than assigned to an agent
    // that will never run.
    expect(anchor.assignee_id).toBeNull();
  });

  test("a card dropped in a column and straight back starts nothing", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const jira = await connectJira(api, orgSlug);
    for (const status of [AUTOMATED_STATUS, "Code Review"]) {
      await addRule(api, orgSlug, jira, { to_status: status });
    }

    expect((await api.post(`${JIRA_STUB_ORIGIN}/__reset`)).ok()).toBe(true);
    // The card has long been in the implementing column…
    await moveInJira(api, "9201", AUTOMATED_STATUS, Date.now() - 10 * 60_000);
    // …when someone drops it in review by mistake and drags it straight back.
    await moveInJira(api, "9202", "Code Review");
    expect((await jira.hook(statusChange("9202", "Code Review"))).ok()).toBe(
      true,
    );
    await moveInJira(api, "9203", AUTOMATED_STATUS);
    expect((await jira.hook(statusChange("9203"))).ok()).toBe(true);
    await page.waitForTimeout(SETTLED_MS);

    // The drop was superseded, and the card went back where it rested: no
    // run in either column, so nothing superseded the one it was waiting on.
    expect(await claimed(jira.orgId)).toEqual([]);
    expect(await anchors(db, jira.orgId)).toEqual([]);
  });

  test("a delivery not signed with the connection's secret is refused", async ({
    authedPage,
  }) => {
    const { page, orgSlug } = authedPage;
    const api = page.context().request;
    const jira = await connectJira(api, orgSlug);
    const path = `/api/_channels/native/jira/${jira.connectionId}/webhook`;
    const body = JSON.stringify(statusChange("9100"));
    const unsigned = await api.post(path, {
      data: body,
      headers: { "content-type": "application/json" },
    });
    expect(unsigned.status()).toBe(401);
    const forged = await api.post(path, {
      data: body,
      headers: {
        "content-type": "application/json",
        "x-hub-signature": `sha256=${createHmac("sha256", "not-the-secret").update(body).digest("hex")}`,
      },
    });
    expect(forged.status()).toBe(401);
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
