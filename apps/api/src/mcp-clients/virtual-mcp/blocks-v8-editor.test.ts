import { describe, expect, test } from "bun:test";
import { getEditorConnectionId } from "@decocms/shared/sdk";
import type { VirtualMCPEntity } from "../../tools/virtual/schema";
import {
  BLOCKS_V8_EDITOR_TOOLS,
  blocksV8EditorConnection,
  narrowEditorGrant,
} from "./blocks-v8-editor";

type VmcpArg = Pick<
  VirtualMCPEntity,
  "organization_id" | "metadata" | "connections"
>;

function vmcp(overrides: Record<string, unknown> = {}): VmcpArg {
  return {
    organization_id: "org_1",
    metadata: { blocksV8: true, editorV8: true },
    connections: [{ connection_id: "conn_github" }],
    ...overrides,
  } as unknown as VmcpArg;
}

describe("blocksV8EditorConnection", () => {
  test("grafts the org's editor connection, edit_open_draft only, onto a Blocks v8 project", () => {
    const conn = blocksV8EditorConnection(vmcp());
    expect(conn).toEqual({
      connection_id: getEditorConnectionId("org_1"),
      selected_tools: ["edit_open_draft"],
      selected_resources: null,
      selected_prompts: null,
    });
    // Never the editor's CMS tools: the open editor frame writes, not the chat.
    for (const tool of ["content_rpc", "publish", "rollback", "update_draft"]) {
      expect(conn?.selected_tools).not.toContain(tool);
    }
  });

  test("skips a project that is not Blocks v8", () => {
    expect(blocksV8EditorConnection(vmcp({ metadata: {} }))).toBeNull();
    expect(
      blocksV8EditorConnection(vmcp({ metadata: { editorV8: true } })),
    ).toBeNull();
    expect(
      blocksV8EditorConnection(vmcp({ metadata: { blocksV8: "true" } })),
    ).toBeNull();
    expect(blocksV8EditorConnection(vmcp({ metadata: null }))).toBeNull();
  });

  test("skips a project with no org", () => {
    expect(blocksV8EditorConnection(vmcp({ organization_id: "" }))).toBeNull();
  });

  test("keeps the project's own selection when it lists the editor itself", () => {
    expect(
      blocksV8EditorConnection(
        vmcp({
          connections: [
            {
              connection_id: getEditorConnectionId("org_1"),
              selected_tools: ["open_site_editor"],
            },
          ],
        }),
      ),
    ).toBeNull();
  });
});

describe("narrowEditorGrant", () => {
  const editorId = getEditorConnectionId("org_1");

  test("an admin's wildcard on the editor becomes edit_open_draft alone", () => {
    expect(
      narrowEditorGrant({ conn_a: ["*"], [editorId]: ["*"] }, editorId),
    ).toEqual({ conn_a: ["*"], [editorId]: [...BLOCKS_V8_EDITOR_TOOLS] });
  });

  test("a role naming edit_open_draft keeps it; one naming only other tools loses the editor", () => {
    expect(
      narrowEditorGrant(
        { [editorId]: ["edit_open_draft", "content_rpc"] },
        editorId,
      ),
    ).toEqual({ [editorId]: ["edit_open_draft"] });
    expect(
      narrowEditorGrant({ [editorId]: ["content_rpc"] }, editorId),
    ).toEqual({});
  });

  test("a denial of edit_open_draft wins over a wildcard", () => {
    expect(
      narrowEditorGrant({ [editorId]: ["*", "!edit_open_draft"] }, editorId),
    ).toEqual({});
  });

  test("grants without the editor are returned as they are", () => {
    const grants = { conn_a: ["x"] };
    expect(narrowEditorGrant(grants, editorId)).toBe(grants);
  });
});
