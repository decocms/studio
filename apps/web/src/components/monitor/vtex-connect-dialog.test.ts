import { describe, expect, it } from "bun:test";
import {
  ingestTitle,
  missingVtexResources,
  preferredVtex,
} from "./vtex-connect-dialog";

describe("missingVtexResources", () => {
  it("names the resources a VTEX 403 lists", () => {
    const message =
      'VTEX 403: {"title":"Forbidden","status":403,"reason":"User does not have access to the resources [FeedHookV3Admin, OMSViewer]"}';
    expect(missingVtexResources(message)).toBe("FeedHookV3Admin, OMSViewer");
  });

  it("leaves other refusals to the key check", () => {
    expect(missingVtexResources('VTEX 401: {"error":"Unauthorized"}')).toBe(
      undefined,
    );
    expect(missingVtexResources('VTEX 403: {"title":"Forbidden"}')).toBe(
      undefined,
    );
  });
});

describe("ingestTitle", () => {
  it("names the ingest after its VTEX account", () => {
    expect(ingestTitle(" newbalance ")).toBe("VTEX · newbalance");
  });

  it("falls back to the generic name without an account", () => {
    expect(ingestTitle(undefined)).toBe("VTEX order monitoring");
    expect(ingestTitle("  ")).toBe("VTEX order monitoring");
  });
});

describe("preferredVtex", () => {
  const vtex = [{ id: "fila" }, { id: "nb" }, { id: "umbro" }];

  it("offers the connection the project aggregates", () => {
    expect(preferredVtex(vtex, new Set(["other", "nb"]))?.id).toBe("nb");
  });

  it("offers the org's first when the project has none", () => {
    expect(preferredVtex(vtex, new Set())?.id).toBe("fila");
    expect(preferredVtex([], new Set(["nb"]))).toBe(undefined);
  });
});
