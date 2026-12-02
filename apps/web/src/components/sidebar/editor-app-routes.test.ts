import { describe, expect, it } from "bun:test";
import {
  EDITOR_VIEW_BY_SIDEBAR_ROW,
  editorAppRoute,
  findEditorConnection,
  isEditorAppRowActive,
} from "./editor-app-routes";

const editor = {
  id: "conn_editor",
  connection_type: "HTTP",
  connection_url: "https://editor.decocms.com/mcp",
};

describe("findEditorConnection", () => {
  it("finds the Editor MCP by URL origin, not id", () => {
    expect(
      findEditorConnection(
        [
          { id: "a", connection_url: "https://example.com/mcp" },
          { id: "v", connection_type: "VIRTUAL", connection_url: null },
          editor,
        ],
        undefined,
      ),
    ).toBe("conn_editor");
  });

  it("accepts a sub-path of /mcp", () => {
    expect(
      findEditorConnection(
        [{ ...editor, connection_url: "https://editor.decocms.com/mcp/x" }],
        undefined,
      ),
    ).toBe("conn_editor");
  });

  it("honours the deployment allowlist", () => {
    expect(findEditorConnection([editor], [])).toBeNull();
    expect(
      findEditorConnection(
        [{ ...editor, connection_url: "http://localhost:8787/mcp" }],
        ["http://localhost:8787"],
      ),
    ).toBe("conn_editor");
  });

  it("ignores other paths, bad URLs and virtual connections", () => {
    expect(
      findEditorConnection(
        [
          { ...editor, connection_url: "https://editor.decocms.com/app" },
          { ...editor, connection_url: "not a url" },
          { ...editor, connection_type: "VIRTUAL" },
        ],
        undefined,
      ),
    ).toBeNull();
    expect(findEditorConnection(undefined, undefined)).toBeNull();
  });
});

describe("editorAppRoute", () => {
  it("keeps every row native with the flag off", () => {
    for (const row of Object.keys(EDITOR_VIEW_BY_SIDEBAR_ROW)) {
      expect(editorAppRoute(row, false, "conn_editor")).toBeNull();
    }
  });

  it("keeps every row native without an Editor connection", () => {
    expect(editorAppRoute("calendar", true, null)).toBeNull();
    expect(editorAppRoute("calendar", true, undefined)).toBeNull();
  });

  it("maps each covered row to its Editor view", () => {
    const panel = "app:conn_editor:open_site_editor";
    expect(editorAppRoute("site-editor", true, "conn_editor")).toEqual({
      panel,
      view: "editor",
    });
    for (const row of [
      "calendar",
      "experiments",
      "assets",
      "releases",
      "hosting",
    ]) {
      expect(editorAppRoute(row, true, "conn_editor")).toEqual({
        panel,
        view: row,
      });
    }
  });

  it("leaves rows the Editor has no view for native", () => {
    for (const row of ["blog", "e2e", "automations"]) {
      expect(editorAppRoute(row, true, "conn_editor")).toBeNull();
    }
  });
});

describe("isEditorAppRowActive", () => {
  const calendar = editorAppRoute("calendar", true, "c")!;
  const site = editorAppRoute("site-editor", true, "c")!;
  it("lights only the row whose view is on screen", () => {
    expect(isEditorAppRowActive(calendar, calendar.panel, "calendar")).toBe(
      true,
    );
    expect(isEditorAppRowActive(site, site.panel, "calendar")).toBe(false);
    expect(isEditorAppRowActive(calendar, "calendar", "calendar")).toBe(false);
  });
  it("treats no view as the Site Editor", () => {
    expect(isEditorAppRowActive(site, site.panel, undefined)).toBe(true);
    expect(isEditorAppRowActive(calendar, calendar.panel, undefined)).toBe(
      false,
    );
  });
});
