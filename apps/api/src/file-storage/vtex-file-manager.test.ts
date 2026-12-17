import { describe, expect, it } from "bun:test";
import {
  pickProjectVtexConnection,
  type ToolResult,
  uploadToVtexFileManager,
  VTEX_MAX_BYTES,
  vtexSkipReason,
  vtexUploadFailure,
} from "./vtex-file-manager";

const vtex = (accountName: string, extra: Record<string, unknown> = {}) => ({
  app_id: "deco/vtex",
  app_name: "vtex",
  status: "active" as const,
  connection_token: null,
  configuration_state: {
    accountName,
    appKey: "synthetic-key",
    appToken: "synthetic-token",
    ...extra,
  },
});

describe("pickProjectVtexConnection", () => {
  it("takes the project's one VTEX connection", () => {
    const store = vtex("storea");
    expect(pickProjectVtexConnection([store])).toBe(store);
  });

  it("refuses to guess between two stores", () => {
    expect(
      pickProjectVtexConnection([vtex("storea"), vtex("storeb")]),
    ).toBeNull();
    expect(
      pickProjectVtexConnection([vtex("storea"), vtex("storea")]),
    ).toBeNull();
  });

  it("ignores other apps that embed a VTEX key, inactive and keyless connections", () => {
    const admin = {
      ...vtex("storeb"),
      app_id: "acme/admin",
      app_name: "admin",
    };
    const inactive = { ...vtex("storec"), status: "inactive" as const };
    const keyless = vtex("stored", { appToken: "" });
    expect(pickProjectVtexConnection([admin, inactive, keyless])).toBeNull();
    expect(
      pickProjectVtexConnection([admin, inactive, keyless, vtex("storea")])
        ?.configuration_state?.accountName,
    ).toBe("storea");
  });
});

describe("vtexSkipReason", () => {
  it("lets the File Manager's image types and MP4 through up to its cap", () => {
    for (const type of [
      "video/mp4",
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "image/svg+xml",
      "IMAGE/PNG; charset=binary",
    ]) {
      expect(vtexSkipReason(type, VTEX_MAX_BYTES)).toBeNull();
    }
    expect(vtexSkipReason("image/png", VTEX_MAX_BYTES + 1)).toBe("too_large");
  });

  it("refuses other video and image types the tool does not take", () => {
    for (const type of [
      "video/webm",
      "video/quicktime",
      "image/avif",
      "image/heic",
      "application/pdf",
    ]) {
      expect(vtexSkipReason(type, 10)).toBe("unsupported_type");
    }
  });
});

describe("vtexUploadFailure", () => {
  it("reads the tool's refusals", () => {
    expect(
      vtexUploadFailure(
        "VTEX File Manager upload failed: Fail to save file (403)",
      ),
    ).toBe("missing_permission");
    expect(vtexUploadFailure("File is larger than 4000000 bytes.")).toBe(
      "too_large",
    );
    expect(
      vtexUploadFailure('".avif" is not accepted by the VTEX File Manager'),
    ).toBe("unsupported_type");
    expect(vtexUploadFailure("Tool VTEX_FILE_MANAGER_UPLOAD not found")).toBe(
      "failed",
    );
  });
});

describe("uploadToVtexFileManager", () => {
  const file = {
    bytes: new Uint8Array([1, 2, 3]),
    filename: "hero.png",
    contentType: "image/png; charset=binary",
  };
  const fileUrl =
    "https://storea.vtexassets.com/assets/vtex.file-manager-graphql/images/x___0123456789abcdef0123456789abcdef.png";

  it("sends the file as base64 with its name and type, and returns its URL", async () => {
    let sent: Record<string, unknown> = {};
    const result = await uploadToVtexFileManager(async (args) => {
      sent = args;
      return { structuredContent: { fileUrl } };
    }, file);
    expect(result).toEqual({ url: fileUrl });
    expect(sent).toEqual({
      filename: "hero.png",
      contentBase64: "AQID",
      mimeType: "image/png",
    });
  });

  it("names each refusal apart from an outage", async () => {
    const answer = (r: ToolResult | Error) => async () => {
      if (r instanceof Error) throw r;
      return r;
    };
    expect(
      await uploadToVtexFileManager(
        answer({
          isError: true,
          content: [{ type: "text", text: "Fail to save file (403)" }],
        }),
        file,
      ),
    ).toEqual({ failure: "missing_permission" });
    expect(
      await uploadToVtexFileManager(
        answer(new Error("Request timed out")),
        file,
      ),
    ).toEqual({ failure: "failed" });
    expect(
      await uploadToVtexFileManager(
        answer({
          structuredContent: { fileUrl: "http://storea.vtexassets.com/x.png" },
        }),
        file,
      ),
    ).toEqual({ failure: "failed" });
    expect(await uploadToVtexFileManager(answer({}), file)).toEqual({
      failure: "failed",
    });
  });
});
