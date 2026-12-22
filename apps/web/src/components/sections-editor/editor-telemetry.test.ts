import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  EDITOR_FLOW_EVENT,
  editorBackendLabel,
  editorFlowError,
  setEditorFlowSink,
  timeEditorFlow,
} from "./editor-telemetry";

describe("editorBackendLabel", () => {
  it("names v7, each v8 source, and a backend not known yet", () => {
    expect(editorBackendLabel({ kind: "legacy" })).toBe("v7");
    expect(
      editorBackendLabel({
        kind: "unavailable",
        source: "local",
      }),
    ).toBe("unavailable");
    expect(editorBackendLabel({ kind: "pending" })).toBe("pending");
    expect(editorBackendLabel(null)).toBe("unknown");
  });
});

describe("editorFlowError", () => {
  it("keeps the class name, a string code and a numeric status, never the message", () => {
    const error = Object.assign(new Error("a secret value"), {
      name: "HostedPublishError",
      code: "production_moved",
      status: 409,
    });
    expect(editorFlowError(error)).toEqual({
      error_kind: "HostedPublishError",
      error_code: "production_moved",
      error_status: 409,
    });
  });

  it("ignores a code or status of another type", () => {
    const error = Object.assign(new TypeError("x"), { code: 7, status: "x" });
    expect(editorFlowError(error)).toEqual({ error_kind: "TypeError" });
  });

  it("names what was thrown when it isn't an Error", () => {
    expect(editorFlowError("nope")).toEqual({ error_kind: "string" });
    expect(editorFlowError(undefined)).toEqual({ error_kind: "undefined" });
  });
});

describe("timeEditorFlow", () => {
  let flows: { event: string; properties: Record<string, unknown> }[] = [];
  beforeEach(() => {
    flows = [];
    setEditorFlowSink((event, properties) => flows.push({ event, properties }));
  });
  afterEach(() => setEditorFlowSink(null));

  it("reports a resolved flow as ok, with its duration", async () => {
    const result = await timeEditorFlow(
      "save",
      { backend: "v7" },
      async () => "saved",
    );
    expect(result).toBe("saved");
    expect(flows).toEqual([
      {
        event: EDITOR_FLOW_EVENT,
        properties: {
          flow: "save",
          outcome: "ok",
          backend: "v7",
          duration_ms: expect.any(Number),
        },
      },
    ]);
    expect(flows[0]?.properties.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("reports a rejected flow as an error and rethrows it", async () => {
    const failure = new RangeError("boom");
    await expect(
      timeEditorFlow("save", { backend: "v8_github" }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(flows.map((f) => f.properties)).toEqual([
      {
        flow: "save",
        outcome: "error",
        backend: "v8_github",
        error_kind: "RangeError",
        duration_ms: expect.any(Number),
      },
    ]);
  });

  it("a flow's own props can't overwrite its name, outcome or duration", async () => {
    await timeEditorFlow("publish", { outcome: "forged" }, async () => null);
    expect(flows[0]?.properties).toMatchObject({
      flow: "publish",
      outcome: "ok",
    });
  });
});
