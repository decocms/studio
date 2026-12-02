import { describe, expect, it } from "bun:test";
import {
  EDITOR_VIEW_BY_SIDEBAR_ROW,
  editorAppRoute,
  editorDestinationRoute,
  findEditorConnection,
  isEditorAppRowActive,
  wellKnownEditorConnection,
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
      "content",
      "calendar",
      "experiments",
      "blog",
      "assets",
      "releases",
      "hosting",
      "settings",
    ]) {
      expect(editorAppRoute(row, true, "conn_editor")).toEqual({
        panel,
        view: row,
      });
    }
    expect(editorAppRoute("monitor", true, "conn_editor")).toEqual({
      panel,
      view: "monitoring",
    });
  });

  it("leaves rows the Editor has no view for native", () => {
    for (const row of ["e2e", "automations", "overview", "files", "plan"]) {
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

describe("wellKnownEditorConnection", () => {
  it("is the org's built-in editor_<org> id when the allowlist names an editor", () => {
    expect(wellKnownEditorConnection("org_1", undefined)).toBe("editor_org_1");
    expect(
      wellKnownEditorConnection("org_1", ["https://editor.example.com"]),
    ).toBe("editor_org_1");
  });

  it("is null without an org or an allowlisted https origin", () => {
    expect(wellKnownEditorConnection(undefined, undefined)).toBeNull();
    expect(wellKnownEditorConnection("org_1", [])).toBeNull();
    expect(
      wellKnownEditorConnection("org_1", ["http://editor.example.com"]),
    ).toBeNull();
  });

  it("routes sidebar rows to the built-in connection, not a manual one", () => {
    const id = wellKnownEditorConnection("org_1", undefined);
    // A manual editor connection exists too; the built-in one is preferred.
    expect(findEditorConnection([editor], undefined)).toBe("conn_editor");
    expect(editorAppRoute("assets", true, id)?.panel).toContain("editor_org_1");
    // Flag off: no route, whichever connection exists.
    expect(editorAppRoute("assets", false, id)).toBeNull();
  });
});

describe("editorDestinationRoute", () => {
  const panel = "app:conn_editor:open_site_editor";
  it("sends a v8 site's Monitor and Settings to the Editor", () => {
    expect(editorDestinationRoute("monitor", "conn_editor", true)).toEqual({
      panel,
      view: "monitoring",
    });
    expect(editorDestinationRoute("settings", "conn_editor", true)).toEqual({
      panel,
      view: "settings",
    });
  });

  it("keeps the native pages for a project that is not a v8 site", () => {
    expect(editorDestinationRoute("monitor", "conn_editor", false)).toBeNull();
    expect(editorDestinationRoute("settings", "conn_editor", false)).toBeNull();
  });

  it("keeps them native without an Editor connection (flag off)", () => {
    expect(editorDestinationRoute("monitor", undefined, true)).toBeNull();
    expect(editorDestinationRoute("settings", null, true)).toBeNull();
  });

  it("never moves the other destination rows", () => {
    for (const row of ["overview", "files", "plan", "tasks", "blog"]) {
      expect(editorDestinationRoute(row, "conn_editor", true)).toBeNull();
    }
  });

  it("lights the Settings row only on the Editor's settings view", () => {
    const settings = editorDestinationRoute("settings", "c", true)!;
    expect(isEditorAppRowActive(settings, settings.panel, "settings")).toBe(
      true,
    );
    expect(isEditorAppRowActive(settings, settings.panel, "monitoring")).toBe(
      false,
    );
  });
});
