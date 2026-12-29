/**
 * A label rule on a channel decides which client organization reads a
 * conversation: created, edited and deleted on the connection's page, and
 * read by the client through its share key. Covers the ingestion route, the
 * page, the share key and the client's own channel together.
 */
import type { APIRequestContext } from "@playwright/test";
import { signUpViaApi } from "../fixtures/auth-api";
import { callSelfMcpTool } from "../fixtures/mcp-tools";
import { expect, newApiContext, test } from "../fixtures/test";

/** A channel in the page's organization with one meeting per participant. */
async function channelWithMeetings(
  request: APIRequestContext,
  orgSlug: string,
  meetings: Record<string, string>,
) {
  const { connection, token } = await callSelfMcpTool<{
    connection: { id: string };
    token: string;
  }>(request, orgSlug, "CHANNELS_CONNECTION_CREATE", {
    source: "slack",
    external_id: `T${crypto.randomUUID()}`,
    name: "Example workspace",
  });
  const res = await request.post("/api/channels/ingest/events", {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      events: Object.entries(meetings).flatMap(([id, email]) => [
        {
          type: "conversation.upsert",
          conversation: {
            id,
            kind: "group",
            title: id,
            participants: [
              { email: "host@studio.example", name: "Host" },
              { email },
            ],
          },
        },
        {
          type: "message.upsert",
          message: {
            id: "m-1",
            conversation_id: id,
            ts: "2026-12-01T10:00:00.000Z",
            text: `Notes of ${id}`,
          },
        },
      ]),
    },
  });
  expect(res.ok(), await res.text()).toBe(true);
  return connection.id;
}

test("a label rule shares a client's conversations with it, and takes them back", async ({
  authedPage,
  playwright,
}) => {
  const { page, orgSlug } = authedPage;
  const request = page.context().request;
  const connectionId = await channelWithMeetings(request, orgSlug, {
    "acme-weekly": "Ana@Acme.example",
    "globex-weekly": "bob@globex.example",
    "lookalike-weekly": "eve@evil-acme.example",
  });
  const { value: label } = await callSelfMcpTool<{ value: { id: string } }>(
    request,
    orgSlug,
    "CHANNELS_LABEL_CREATE",
    { key: "client", value: "acme" },
  );
  const { key } = await callSelfMcpTool<{ key: string }>(
    request,
    orgSlug,
    "CHANNELS_SHARE_KEY_CREATE",
    { name: "Acme", label_value_ids: [label.id] },
  );

  const client = await newApiContext(playwright);
  const { orgSlug: clientSlug } = await signUpViaApi(client);
  const clientReads = async () =>
    (
      await callSelfMcpTool<{ conversations: { id: string }[] }>(
        client,
        clientSlug,
        "CHANNELS_CONVERSATION_LIST",
        { limit: 50 },
      )
    ).conversations.map((c) => c.id);
  await page.goto(
    `/${orgSlug}/library?section=channels&connection=${connectionId}`,
  );
  await page.getByRole("button", { name: "New rule" }).click();
  await page
    .getByRole("textbox", { name: "An email at the domain" })
    .fill("@acme.example");
  await page
    .getByRole("combobox", { name: "Give the label and share" })
    .click();
  await page.getByRole("option", { name: "client: acme" }).click();
  await page.getByRole("button", { name: "Save rule" }).click();
  await expect(page.getByText("@acme.example")).toBeVisible();
  // The rule does nothing until the channel's participants are trusted, and
  // that names the stored conversations it shares before it does.
  expect(await clientReads()).toEqual([]);
  const trust = page.getByRole("switch", { name: "Trust the participants" });
  await expect(trust).not.toBeChecked();
  await trust.click();
  const asking = page.getByRole("alertdialog");
  await expect(asking.getByText("This shares 1 conversation")).toBeVisible();
  await expect(asking.getByText("acme-weekly")).toBeVisible();
  expect(await clientReads()).toEqual([]);
  await asking.getByRole("button", { name: "Share and turn on" }).click();
  await expect(trust).toBeChecked();
  // A key is only added once it has something to show.
  await callSelfMcpTool(client, clientSlug, "CHANNELS_CONNECTION_ADD", { key });
  await expect.poll(clientReads).toEqual(["acme-weekly"]);

  await page
    .getByRole("button", { name: "Edit the rule for acme.example" })
    .click();
  await page
    .getByRole("textbox", { name: "An email at the domain" })
    .fill("globex.example");
  await page.getByRole("button", { name: "Save rule" }).click();
  await expect(page.getByText("This shares 1 conversation")).toBeVisible();
  await expect(
    page.getByRole("dialog").getByText("globex-weekly"),
  ).toBeVisible();
  expect(await clientReads()).toEqual(["acme-weekly"]);
  await page.getByRole("button", { name: "Share and save" }).click();
  await expect(page.getByText("@globex.example")).toBeVisible();
  await expect.poll(clientReads).toEqual(["globex-weekly"]);

  await page
    .getByRole("button", { name: "Delete the rule for globex.example" })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete" })
    .click();
  await expect(page.getByText("No rules yet.")).toBeVisible();
  await expect.poll(clientReads).toEqual([]);
  await client.dispose();
});
