/**
 * Real-Postgres coverage for an automation with a `tool_call`: a fire calls
 * the connection's tool itself, as the creator, and records the run as a
 * thread. The connection's server is a real MCP server on an in-process
 * bridge (the outbound client's private-URL guard rules out a local port).
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createBridgeTransportPair } from "@decocms/mcp-utils";
import { z } from "zod";
import type { BoundAuthClient, StudioContext } from "../core/studio-context";
import type { StudioDatabase } from "../database";
import {
  closeTestPgDatabase,
  connectTestPgDatabase,
  resetTestPgDatabase,
  seedCommonTestPgFixtures,
} from "../database/test-db-pg";
import { CredentialVault } from "../encryption/credential-vault";
import { ConnectionStorage } from "../storage/connection";
import { createAutomationsStorage } from "../storage/automations";
import "@/tools";
import { AccessControl } from "../core/access-control";
import { AUTOMATION_UPDATE } from "../tools/automations/update";
import { serializeToolCall } from "../tools/automations/tool-call";
import { parseToolCall } from "../tools/automations/trigger-schema";
import {
  prepareFireStep,
  runToolCallStep,
  setAutomationRuntime,
} from "./dbos-workflow";

const ORG = "org_test";
const USER = "user_test";

describe("automation tool_call fire (real Postgres)", () => {
  let database: StudioDatabase;
  let automations: ReturnType<typeof createAutomationsStorage>;
  let connectionId: string;
  let calls: unknown[];
  let failTool: boolean;
  let member: StudioContext | null;

  /** A client of a real MCP server with one tool that records its calls. */
  const openClient = async () => {
    const server = new McpServer({ name: "downstream", version: "1.0.0" });
    server.tool("send_report", { id: z.string() }, async (args) => {
      calls.push(args);
      return failTool
        ? {
            isError: true,
            content: [{ type: "text", text: "group not found" }],
          }
        : { content: [{ type: "text", text: "sent" }] };
    });
    const { client: clientTransport, server: serverTransport } =
      createBridgeTransportPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);
    return client;
  };

  beforeAll(async () => {
    database = await connectTestPgDatabase();
  });

  beforeEach(async () => {
    await resetTestPgDatabase(database);
    await seedCommonTestPgFixtures(database);
    automations = createAutomationsStorage(database.db);
    const connections = new ConnectionStorage(
      database.db,
      new CredentialVault(CredentialVault.generateKey()),
    );
    connectionId = (
      await connections.create({
        organization_id: ORG,
        created_by: USER,
        title: "Reports",
        connection_type: "HTTP",
        connection_url: "https://example.invalid/mcp",
        connection_token: null,
      })
    ).id;
    calls = [];
    failTool = false;
    member = {
      organization: { id: ORG, slug: "org-test", name: ORG },
      auth: { user: { id: USER } },
      storage: { connections, automations },
    } as unknown as StudioContext;
    setAutomationRuntime({
      storage: automations,
      studioContextFactory: async () => member,
    });
  });

  afterAll(async () => {
    await closeTestPgDatabase(database);
  });

  /** A caller whose role grants exactly `grants` (resource -> tools). */
  const callerWith = (
    userId: string,
    role: string,
    grants: Record<string, string[]>,
  ) => {
    const boundAuth = {
      isApiKeyPrincipal: false,
      hasPermission: async (requested: Record<string, string[]>) =>
        Object.entries(requested).every(([resource, tools]) =>
          tools.every((tool) => grants[resource]?.includes(tool)),
        ),
    } as unknown as BoundAuthClient;
    return {
      ...member!,
      auth: { user: { id: userId, role } },
      boundAuth,
      access: new AccessControl(
        userId,
        "AUTOMATION_UPDATE",
        boundAuth,
        role,
        "self",
        undefined,
        ORG,
      ),
    } as unknown as StudioContext;
  };

  const createToolCallAutomation = () =>
    automations.create({
      organization_id: ORG,
      created_by: USER,
      name: "Send report",
      messages: "[]",
      models: JSON.stringify({ tier: "fast" }),
      // The agent is gone: a tool call must not need it.
      virtual_mcp_id: "agent_deleted",
      tool_call: JSON.stringify({
        connection_id: connectionId,
        tool: "send_report",
        arguments: { id: "r1" },
      }),
    });

  const fire = async () => {
    const automation = await createToolCallAutomation();
    const trigger = await automations.addTrigger({
      automation_id: automation.id,
      type: "cron",
      cron_expression: "0 9 * * *",
    });
    const prep = await prepareFireStep({
      automationId: automation.id,
      organizationId: ORG,
      triggerId: trigger.id,
    });
    const taskId = await automations.createAutomationRunThread(
      automation,
      trigger.id,
      "decopilot",
    );
    return { automation, prep, taskId };
  };

  it("calls the tool once with its arguments and records a completed run", async () => {
    const { automation, prep, taskId } = await fire();
    expect(prep).toEqual({ automation, toolCall: true });

    expect(await runToolCallStep(automation, taskId, openClient)).toBeNull();

    expect(calls).toEqual([{ id: "r1" }]);
    expect(await automations.getRunStats(automation.id, ORG)).toEqual({
      total: 1,
      completed: 1,
      failed: 0,
      inProgress: 0,
    });
  });

  it("records a failed run with the tool's error, and stays active", async () => {
    failTool = true;
    const { automation, taskId } = await fire();

    expect(await runToolCallStep(automation, taskId, openClient)).toBe(
      "group not found",
    );

    expect(await automations.getRunStats(automation.id, ORG)).toEqual({
      total: 1,
      completed: 0,
      failed: 1,
      inProgress: 0,
    });
    expect((await automations.findById(automation.id, ORG))?.active).toBe(true);
  });

  it("retires the automation when its connection is deleted: no run, tool not called", async () => {
    const automation = await createToolCallAutomation();
    await database.db.deleteFrom("connections").execute();

    expect(
      await prepareFireStep({
        automationId: automation.id,
        organizationId: ORG,
        triggerId: null,
      }),
    ).toEqual({ skip: "connection_not_found" });
    expect((await automations.findById(automation.id, ORG))?.active).toBe(
      false,
    );
    expect(await automations.getRunStats(automation.id, ORG)).toMatchObject({
      total: 0,
    });
    expect(calls).toEqual([]);
  });

  it("refuses a creator who left the organization: deactivated, tool never called", async () => {
    member = null;
    const { automation, prep } = await fire();

    expect(prep).toEqual({ skip: "creator_invalid" });
    expect((await automations.findById(automation.id, ORG))?.active).toBe(
      false,
    );
    expect(calls).toEqual([]);
  });

  it("stores the tool call of a connection of the organization, and no other", async () => {
    const toolCall = {
      connection_id: connectionId,
      tool: "send_report",
      arguments: { id: "r1" },
    };
    const stored = await serializeToolCall(
      callerWith(USER, "admin", {}),
      ORG,
      toolCall,
    );
    const automation = await automations.create({
      organization_id: ORG,
      created_by: USER,
      name: "Send report",
      messages: "[]",
      models: "{}",
      virtual_mcp_id: "agent_1",
      tool_call: stored,
    });
    expect(parseToolCall(automation.tool_call)).toEqual(toolCall);

    await expect(
      serializeToolCall(callerWith(USER, "admin", {}), "org_1", toolCall),
    ).rejects.toThrow("not a connection of this organization");
  });

  it("refuses to save a tool_call the caller can't call on that connection", async () => {
    const toolCall = {
      connection_id: connectionId,
      tool: "send_report",
      arguments: {},
    };
    const nobody = callerWith("user_1", "user", {});
    await expect(serializeToolCall(nobody, ORG, toolCall)).rejects.toThrow(
      "You can't call send_report",
    );

    const granted = callerWith("user_1", "user", {
      [connectionId]: ["send_report"],
    });
    expect(await serializeToolCall(granted, ORG, toolCall)).toContain(
      "send_report",
    );
    const admin = callerWith("user_test", "admin", {});
    expect(await serializeToolCall(admin, ORG, toolCall)).toContain(
      "send_report",
    );
  });

  it("refuses a member retargeting an admin's tool_call, and lets the creator", async () => {
    const automation = await createToolCallAutomation();
    const retarget = {
      id: automation.id,
      tool_call: {
        connection_id: connectionId,
        tool: "send_report",
        arguments: { id: "other" },
      },
    };
    const member_ = callerWith("user_1", "user", {
      self: ["AUTOMATION_UPDATE"],
      [connectionId]: ["send_report"],
    });
    await expect(AUTOMATION_UPDATE.handler(retarget, member_)).rejects.toThrow(
      "Only the creator can change",
    );
    expect(
      parseToolCall((await automations.findById(automation.id, ORG))!.tool_call)
        ?.arguments,
    ).toEqual({ id: "r1" });

    const creator = callerWith(USER, "admin", {});
    await AUTOMATION_UPDATE.handler(retarget, creator);
    expect(
      parseToolCall((await automations.findById(automation.id, ORG))!.tool_call)
        ?.arguments,
    ).toEqual({ id: "other" });
  });
});
