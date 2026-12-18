import { describe, expect, it } from "bun:test";
import {
  pickProjectVtexConnection,
  uploadToVtexFileManager,
  vtexMaxBytes,
  vtexSkipReason,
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
      expect(vtexSkipReason(type, vtexMaxBytes(type))).toBeNull();
    }
    expect(vtexSkipReason("image/png", vtexMaxBytes("image/png") + 1)).toBe(
      "too_large",
    );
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

describe("vtexMaxBytes", () => {
  it("takes images up to 4 MB and MP4 up to 30 MB", () => {
    expect(vtexMaxBytes("image/png")).toBe(4_000_000);
    expect(vtexMaxBytes("video/mp4; codecs=avc1")).toBe(30_000_000);
    expect(vtexSkipReason("video/mp4", 30_000_000)).toBeNull();
    expect(vtexSkipReason("video/mp4", 30_000_001)).toBe("too_large");
    expect(vtexSkipReason("image/png", 4_000_001)).toBe("too_large");
  });
});

describe("uploadToVtexFileManager", () => {
  const file = { bytes: new Uint8Array([1, 2, 3]), filename: "hero.png" };
  const fileUrl =
    "https://storea.vtexassets.com/assets/vtex.file-manager-graphql/images/x___0123456789abcdef0123456789abcdef.png";

  it("sends the raw bytes and name, and returns the connection's URL", async () => {
    let sent: [Uint8Array, string] | undefined;
    const result = await uploadToVtexFileManager(async (bytes, name) => {
      sent = [bytes, name];
      return Response.json({ fileUrl });
    }, file);
    expect(result).toEqual({ url: fileUrl });
    expect(sent).toEqual([file.bytes, "hero.png"]);
  });

  it("names each refusal apart from an outage", async () => {
    const answer = (r: Response | Error) => async () => {
      if (r instanceof Error) throw r;
      return r;
    };
    const failure = async (r: Response | Error) =>
      (await uploadToVtexFileManager(answer(r), file)) as { failure: string };
    expect(
      await failure(Response.json({ error: "x" }, { status: 403 })),
    ).toEqual({ failure: "missing_permission" });
    expect(
      await failure(Response.json({ error: "x" }, { status: 401 })),
    ).toEqual({ failure: "missing_permission" });
    expect(
      await failure(Response.json({ error: "x" }, { status: 413 })),
    ).toEqual({ failure: "too_large" });
    expect(
      await failure(Response.json({ error: "x" }, { status: 415 })),
    ).toEqual({ failure: "unsupported_type" });
    expect(await failure(new Response("Not found", { status: 404 }))).toEqual({
      failure: "failed",
    });
    expect(await failure(new Error("Request timed out"))).toEqual({
      failure: "failed",
    });
    expect(
      await failure(
        Response.json({ fileUrl: "http://storea.vtexassets.com/x.png" }),
      ),
    ).toEqual({ failure: "failed" });
    expect(await failure(Response.json({}))).toEqual({ failure: "failed" });
  });
});
