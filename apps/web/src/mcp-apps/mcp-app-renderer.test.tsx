import { setupComponentTest } from "../../test/setup";
setupComponentTest();
// Never let happy-dom fetch the app URL / run srcdoc pages.
(
  globalThis as unknown as {
    happyDOM?: { settings: Record<string, unknown> };
  }
).happyDOM!.settings.disableIframePageLoading = true;
import { beforeEach, describe, expect, it, mock } from "bun:test";
import { render } from "@testing-library/react";

// The frame's data + gating hooks, stubbed: the resource read (client path),
// the current project's "Editor v8" and the deployment allowlist from /api/config.
const state = {
  editorV8: false,
  origins: ["https://editor.decocms.com"] as string[] | undefined,
  meta: {} as Record<string, unknown>,
};
mock.module("@/sdk", () => ({
  useUiResourceHtml: () => ({ data: { html: "", allow: "", appUrl: null } }),
  useMCPReadResource: () => ({
    data: {
      contents: [
        {
          text: "<html><head></head><body>app</body></html>",
          _meta: state.meta,
        },
      ],
    },
  }),
}));
mock.module("../hooks/use-editor-v8-project.ts", () => ({
  useCurrentProjectEditorV8: () => state.editorV8,
}));
mock.module("../hooks/use-public-config.ts", () => ({
  usePublicConfigOptional: () => ({ mcpAppUrlOrigins: state.origins }),
}));
mock.module("../hooks/use-preferences.ts", () => ({
  usePreferences: () => [{ language: "en" }],
}));
mock.module("@/lib/auth-client", () => ({
  authClient: { useSession: () => ({ data: null }) },
}));
// The bridge itself is covered elsewhere (origin-transport.test.ts).
mock.module("./use-app-bridge.ts", () => ({
  useAppBridge: () => ({
    height: 150,
    isLoading: false,
    error: null,
    iframeRef: () => {},
  }),
}));
mock.module("../lib/posthog-client", () => ({ track: () => {} }));

const { MCPAppRenderer, URL_FRAME_SANDBOX, urlFrameAllow } = await import(
  "./mcp-app-renderer"
);

const SRCDOC_SANDBOX = "allow-scripts allow-forms allow-popups allow-downloads";
const client = {} as never;
const iframe = () => {
  const { container } = render(
    <MCPAppRenderer resourceURI="ui://sites/editor" client={client} />,
  );
  return container.querySelector("iframe")!;
};

describe("MCPAppRenderer: srcdoc vs app URL", () => {
  beforeEach(() => {
    state.editorV8 = false;
    state.origins = ["https://editor.decocms.com"];
    state.meta = { "deco/appUrl": "https://editor.decocms.com/app" };
  });

  it("flag off: srcdoc frame, as before", () => {
    const f = iframe();
    expect(f.getAttribute("srcdoc")).toContain("Content-Security-Policy");
    expect(f.getAttribute("src")).toBeNull();
    expect(f.getAttribute("sandbox")).toBe(SRCDOC_SANDBOX);
  });

  it("flag on, URL not allowlisted: srcdoc frame", () => {
    state.editorV8 = true;
    state.meta = { "deco/appUrl": "https://evil.test/app" };
    const f = iframe();
    expect(f.getAttribute("src")).toBeNull();
    expect(f.getAttribute("sandbox")).toBe(SRCDOC_SANDBOX);
  });

  it("flag on, empty allowlist or no URL: srcdoc frame", () => {
    state.editorV8 = true;
    state.origins = [];
    expect(iframe().getAttribute("src")).toBeNull();
    state.origins = ["https://editor.decocms.com"];
    state.meta = {};
    expect(iframe().getAttribute("src")).toBeNull();
  });

  it("flag on + allowlisted URL: loads the app by URL with its own origin", () => {
    state.editorV8 = true;
    const f = iframe();
    expect(f.getAttribute("src")).toBe("https://editor.decocms.com/app");
    expect(f.getAttribute("srcdoc")).toBeNull();
    expect(f.getAttribute("sandbox")).toBe(URL_FRAME_SANDBOX);
    expect(URL_FRAME_SANDBOX).toContain("allow-same-origin");
  });

  it("URL frame may write the clipboard; srcdoc frame only if declared", () => {
    state.editorV8 = true;
    expect(iframe().getAttribute("allow")).toBe("clipboard-write");
    state.editorV8 = false;
    expect(iframe().getAttribute("allow")).toBeNull();
    expect(urlFrameAllow("microphone")).toBe("microphone; clipboard-write");
    expect(urlFrameAllow("clipboard-write")).toBe("clipboard-write");
  });
});
