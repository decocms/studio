import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setEditorFlowSink } from "@/components/sections-editor/editor-telemetry";
import {
  acceptsEditorFlows,
  EDITOR_FLOW_EVENT,
  editorAppFlowProps,
  handleEditorFlowLog,
} from "./editor-app-flows";

const valid = {
  flow: "save",
  outcome: "ok",
  duration_ms: 412.4,
  editor: "v8",
  backend: "v8_hosted",
  blocks: 1,
  rounds: 1,
};

describe("editorAppFlowProps", () => {
  it("keeps a valid flow and its known props", () => {
    expect(editorAppFlowProps(valid)).toEqual({
      flow: "save",
      outcome: "ok",
      duration_ms: 412,
      editor: "v8",
      backend: "v8_hosted",
      blocks: 1,
      rounds: 1,
    });
  });

  it("drops an event with an unknown flow, outcome or editor", () => {
    expect(editorAppFlowProps({ ...valid, flow: "boot" })).toBeNull();
    expect(editorAppFlowProps({ ...valid, outcome: "maybe" })).toBeNull();
    expect(editorAppFlowProps({ ...valid, editor: "v7" })).toBeNull();
    expect(editorAppFlowProps({ ...valid, editor: undefined })).toBeNull();
    expect(editorAppFlowProps(null)).toBeNull();
    expect(editorAppFlowProps("save")).toBeNull();
  });

  it("drops an event whose duration is not a sane number", () => {
    expect(editorAppFlowProps({ ...valid, duration_ms: -1 })).toBeNull();
    expect(editorAppFlowProps({ ...valid, duration_ms: "12" })).toBeNull();
    expect(editorAppFlowProps({ ...valid, duration_ms: Infinity })).toBeNull();
    expect(
      editorAppFlowProps({ ...valid, duration_ms: 2 * 60 * 60 * 1000 }),
    ).toBeNull();
  });

  it("drops unknown props and strings that could carry content", () => {
    const props = editorAppFlowProps({
      ...valid,
      email: "ana@example.com",
      message: "block home failed",
      error_kind: "Error: ana@example.com",
      error_code: "https://site.example/p?x=1",
      surface: "has spaces",
      kind: "a".repeat(65),
    });
    expect(props).toEqual({
      flow: "save",
      outcome: "ok",
      duration_ms: 412,
      editor: "v8",
      backend: "v8_hosted",
      blocks: 1,
      rounds: 1,
    });
  });

  it("drops a prop of the wrong type, keeps a numeric error code", () => {
    expect(
      editorAppFlowProps({
        ...valid,
        outcome: "error",
        blocks: "1",
        waited_for_preview: "yes",
        error_kind: "CmsError",
        error_code: -32002,
        error_status: 409,
        preview_ms: null,
      }),
    ).toEqual({
      flow: "save",
      outcome: "error",
      duration_ms: 412,
      editor: "v8",
      backend: "v8_hosted",
      rounds: 1,
      error_kind: "CmsError",
      error_code: -32002,
      error_status: 409,
      preview_ms: null,
    });
  });
});

describe("acceptsEditorFlows", () => {
  it("only the Editor app loaded by URL", () => {
    expect(
      acceptsEditorFlows("https://editor.decocms.com/app", "open_site_editor"),
    ).toBe(true);
    expect(acceptsEditorFlows(null, "open_site_editor")).toBe(false);
    expect(
      acceptsEditorFlows("https://editor.decocms.com/app", "render_html"),
    ).toBe(false);
    expect(
      acceptsEditorFlows("https://editor.decocms.com/app", undefined),
    ).toBe(false);
  });
});

describe("handleEditorFlowLog", () => {
  const events: Array<{ event: string; properties: Record<string, unknown> }> =
    [];
  beforeEach(() => {
    events.length = 0;
    setEditorFlowSink((event, properties) =>
      events.push({ event, properties }),
    );
  });
  afterEach(() => setEditorFlowSink(null));

  it("sends a valid flow from the Editor app on", () => {
    expect(
      handleEditorFlowLog({ logger: EDITOR_FLOW_EVENT, data: valid }, true),
    ).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe("perf_editor_flow");
    expect(events[0]?.properties).toMatchObject({ flow: "save", editor: "v8" });
  });

  it("swallows the same message from another frame", () => {
    expect(
      handleEditorFlowLog({ logger: EDITOR_FLOW_EVENT, data: valid }, false),
    ).toBe(true);
    expect(events).toHaveLength(0);
  });

  it("swallows an invalid flow without sending it", () => {
    expect(
      handleEditorFlowLog(
        { logger: EDITOR_FLOW_EVENT, data: { ...valid, flow: "x" } },
        true,
      ),
    ).toBe(true);
    expect(events).toHaveLength(0);
  });

  it("leaves any other log message to the caller", () => {
    expect(handleEditorFlowLog({ logger: "app", data: valid }, true)).toBe(
      false,
    );
    expect(handleEditorFlowLog({ data: valid }, true)).toBe(false);
    expect(events).toHaveLength(0);
  });
});
