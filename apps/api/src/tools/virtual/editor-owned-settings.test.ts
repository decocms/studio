import { describe, expect, it } from "bun:test";
import { ForbiddenError } from "../../core/access-control";
import type { StudioContext } from "../../core/studio-context";
import { refuseEditorOwnedMetadataWrite } from "./editor-v8-switch";
import { COLLECTION_VIRTUAL_MCP_UPDATE } from "./update";

const ORG = "org_1";

/** One project in memory behind the update tool. */
function setup(metadata: Record<string, unknown> | null) {
  const row = {
    id: "vir_1",
    organization_id: ORG,
    title: "Acme",
    metadata,
    connections: [],
  };
  const writes: unknown[] = [];
  const virtualMcps = {
    findById: async (id: string) => (id === row.id ? { ...row } : null),
    update: async (_id: string, _by: string, data: { metadata?: unknown }) => {
      writes.push(data);
      if (data.metadata !== undefined) {
        row.metadata = data.metadata as Record<string, unknown> | null;
      }
      return { ...row };
    },
  };
  const ctx = {
    auth: {
      user: { id: "usr_1", role: "owner" },
      permissions: {},
      permissionsOrganizationId: ORG,
    },
    organization: { id: ORG, slug: "acme", name: "Acme", role: "owner" },
    access: { check: async () => {}, getRole: () => "owner" },
    storage: { virtualMcps },
  } as unknown as StudioContext;
  const update = (data: Record<string, unknown>) =>
    COLLECTION_VIRTUAL_MCP_UPDATE.handler({ id: row.id, data } as never, ctx);
  return { row, writes, update };
}

const v8 = {
  editorV8: true,
  instructions: "a",
  previewServerUrl: "https://preview.acme.com/",
  fastPreviewInPlace: true,
};

describe("Editor-owned site settings on COLLECTION_VIRTUAL_MCP_UPDATE", () => {
  it("refuses changing previewServerUrl, productionUrl or fastPreviewInPlace with Editor v8 on", async () => {
    for (const metadata of [
      { previewServerUrl: "https://other.acme.com" },
      { previewServerUrl: null },
      { productionUrl: "https://www.acme.com" },
      { fastPreviewInPlace: false },
    ]) {
      const t = setup({ ...v8 });
      const attempt = t.update({ metadata });
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenError);
      await expect(t.update({ metadata })).rejects.toThrow(
        /deco Editor owns its site settings/,
      );
      expect(t.writes).toEqual([]);
    }
  });

  it("names every field it refuses", async () => {
    const t = setup({ ...v8 });
    await expect(
      t.update({
        metadata: {
          previewServerUrl: "https://x.com",
          fastPreviewInPlace: false,
        },
      }),
    ).rejects.toThrow(/previewServerUrl, fastPreviewInPlace/);
  });

  it("refuses clearing metadata when it would drop them", async () => {
    const t = setup({ ...v8 });
    await expect(t.update({ metadata: null })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it("keeps everything else editable, and accepts echoed values", async () => {
    const t = setup({ ...v8 });
    // The settings form saves the whole metadata, echoing the stored values
    // (URLs compared normalized).
    await t.update({
      title: "Acme 2",
      metadata: {
        instructions: "b",
        previewServerUrl: "https://preview.acme.com",
        fastPreviewInPlace: true,
        productionUrl: null,
      },
    });
    expect(t.row.metadata).toMatchObject({
      instructions: "b",
      previewServerUrl: "https://preview.acme.com",
      fastPreviewInPlace: true,
    });
  });

  it("accepts the form migrating a legacy productionUrl to previewServerUrl", async () => {
    const t = setup({ editorV8: true, productionUrl: "https://shop.acme.com" });
    await t.update({
      metadata: {
        productionUrl: "https://shop.acme.com",
        previewServerUrl: "https://shop.acme.com/",
      },
    });
    expect(t.writes).toHaveLength(1);
  });

  it("leaves projects without Editor v8 alone", async () => {
    const t = setup({
      previewServerUrl: "https://a.com",
      fastPreviewInPlace: true,
    });
    await t.update({
      metadata: {
        previewServerUrl: "https://b.com",
        productionUrl: "https://c.com",
        fastPreviewInPlace: false,
      },
    });
    expect(t.row.metadata).toMatchObject({
      previewServerUrl: "https://b.com",
      productionUrl: "https://c.com",
      fastPreviewInPlace: false,
    });
  });
});

describe("refuseEditorOwnedMetadataWrite", () => {
  it("follows editorV8 sent in the same call over the stored setting", () => {
    const change = { previewServerUrl: "https://b.com" };
    expect(() => refuseEditorOwnedMetadataWrite({}, change, true)).toThrow(
      ForbiddenError,
    );
    expect(() =>
      refuseEditorOwnedMetadataWrite({ editorV8: true }, change, false),
    ).not.toThrow();
  });

  it("passes when metadata is not sent, or empty values stay empty", () => {
    expect(() =>
      refuseEditorOwnedMetadataWrite({ editorV8: true }, undefined, undefined),
    ).not.toThrow();
    expect(() =>
      refuseEditorOwnedMetadataWrite(
        { editorV8: true },
        {
          previewServerUrl: "",
          fastPreviewInPlace: false,
          productionUrl: null,
        },
        undefined,
      ),
    ).not.toThrow();
    expect(() =>
      refuseEditorOwnedMetadataWrite({ editorV8: true }, null, undefined),
    ).not.toThrow();
  });
});
