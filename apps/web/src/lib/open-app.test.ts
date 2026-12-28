import { describe, expect, test } from "bun:test";
import { openAppOf } from "./open-app";

describe("openAppOf", () => {
  const isApp = (app: string) =>
    ["site-editor", "assets", "reports"].includes(app);
  const connectionApp = (id: string, toolName: string) =>
    `app:${id}:${toolName}`;
  const match = (
    staticData: {
      mainView?: string;
      siteEditorView?: "preview" | "content" | "code";
      local?: boolean;
    },
    params?: Record<string, string>,
  ) => ({ staticData, params });

  test("a project's app route is that app in that project", () => {
    expect(
      openAppOf(
        [match({}), match({ mainView: "assets" }, { agentId: "p1" })],
        isApp,
        connectionApp,
      ),
    ).toEqual({ app: "assets", projectId: "p1" });
  });

  test("a project's Site Editor tabs are all the Site Editor", () => {
    for (const [mainView, siteEditorView] of [
      ["site-editor", "preview"],
      ["content", "content"],
      ["code", "code"],
    ] as const) {
      expect(
        openAppOf(
          [match({ mainView, siteEditorView }, { agentId: "p1" })],
          isApp,
          connectionApp,
        ),
      ).toEqual({ app: "site-editor", projectId: "p1" });
    }
  });

  test("a connection's app is that pinned view in that project", () => {
    expect(
      openAppOf(
        [
          match(
            { mainView: "app" },
            { agentId: "p1", connectionId: "conn_1", toolName: "open" },
          ),
        ],
        isApp,
        connectionApp,
      ),
    ).toEqual({
      app: "app:conn_1:open",
      projectId: "p1",
      connection: { id: "conn_1", toolName: "open" },
    });
  });

  test("every account-less /site-editor tab is the Site Editor", () => {
    for (const [mainView, siteEditorView] of [
      ["site-editor", "preview"],
      ["content", "content"],
      ["code", "code"],
    ] as const) {
      expect(
        openAppOf(
          [match({ mainView, siteEditorView, local: true })],
          isApp,
          connectionApp,
        ),
      ).toEqual({ app: "site-editor", projectId: null });
    }
  });

  test("the account-less /site-editor is the Site Editor, with no project", () => {
    expect(
      openAppOf(
        [
          match({}),
          match({
            mainView: "content",
            siteEditorView: "content",
            local: true,
          }),
        ],
        isApp,
        connectionApp,
      ),
    ).toEqual({ app: "site-editor", projectId: null });
  });

  test("an org-level route with no project is no open app", () => {
    expect(
      openAppOf([match({ mainView: "reports" }, {})], isApp, connectionApp),
    ).toBeNull();
  });

  test("a place, not an app, is no open app", () => {
    expect(
      openAppOf(
        [match({ mainView: "board" }, { agentId: "p1" })],
        isApp,
        connectionApp,
      ),
    ).toBeNull();
    expect(openAppOf([match({})], isApp, connectionApp)).toBeNull();
  });
});
