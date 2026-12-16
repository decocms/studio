import { describe, expect, it } from "bun:test";
import {
  pickProjectVtexStore,
  uploadToVtexFileManager,
  VTEX_MAX_BYTES,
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

describe("pickProjectVtexStore", () => {
  it("takes the project's one VTEX connection", () => {
    expect(pickProjectVtexStore([vtex("storea")])).toEqual({
      accountName: "storea",
      appKey: "synthetic-key",
      appToken: "synthetic-token",
    });
  });

  it("refuses to guess between two stores", () => {
    expect(pickProjectVtexStore([vtex("storea"), vtex("storeb")])).toBeNull();
    expect(pickProjectVtexStore([vtex("storea"), vtex("storea")])).toBeNull();
  });

  it("ignores other apps that embed a VTEX key, inactive and keyless connections", () => {
    const admin = {
      ...vtex("storeb"),
      app_id: "acme/admin",
      app_name: "admin",
    };
    const inactive = { ...vtex("storec"), status: "inactive" as const };
    const keyless = vtex("stored", { appToken: "" });
    expect(pickProjectVtexStore([admin, inactive, keyless])).toBeNull();
    expect(
      pickProjectVtexStore([admin, inactive, keyless, vtex("storea")])
        ?.accountName,
    ).toBe("storea");
  });

  it("refuses an account name that is not a host label", () => {
    expect(pickProjectVtexStore([vtex("evil.example/x")])).toBeNull();
    expect(pickProjectVtexStore([vtex("a@b")])).toBeNull();
  });
});

describe("vtexSkipReason", () => {
  it("lets the File Manager's image types through up to 4 MB", () => {
    expect(vtexSkipReason("image/png", 10)).toBeNull();
    expect(vtexSkipReason("image/jpeg; charset=x", VTEX_MAX_BYTES)).toBeNull();
    expect(vtexSkipReason("image/png", VTEX_MAX_BYTES + 1)).toBe("too_large");
    expect(vtexSkipReason("image/avif", 10)).toBe("unsupported_type");
    expect(vtexSkipReason("video/mp4", 10)).toBe("unsupported_type");
  });
});

describe("uploadToVtexFileManager", () => {
  const store = {
    accountName: "storea",
    appKey: "synthetic-key",
    appToken: "synthetic-token",
  };
  const file = {
    bytes: new Uint8Array([1, 2, 3]),
    filename: "hero.png",
    contentType: "image/png",
  };
  const respond = (body: unknown, status = 200) =>
    (async () =>
      new Response(JSON.stringify(body), {
        status,
      })) as unknown as typeof fetch;

  it("posts the multipart upload to the account's gateway with the key", async () => {
    let seen: Request | null = null;
    const fileUrl =
      "https://storea.vtexassets.com/assets/vtex.file-manager-graphql/images/x___y.png";
    const result = await uploadToVtexFileManager(store, file, (async (
      input: string,
      init: RequestInit,
    ) => {
      seen = new Request(input, init);
      return new Response(
        JSON.stringify({ data: { uploadFile: { fileUrl } } }),
      );
    }) as unknown as typeof fetch);
    expect(result).toEqual({ url: fileUrl });
    const req = seen as unknown as Request;
    expect(new URL(req.url).host).toBe("storea.myvtex.com");
    expect(req.headers.get("x-vtex-api-appkey")).toBe("synthetic-key");
    const form = await req.formData();
    expect(JSON.parse(String(form.get("map")))).toEqual({
      "0": ["variables.file"],
    });
    expect((form.get("0") as File).name).toBe("hero.png");
  });

  it("names a refused key apart from an outage", async () => {
    // What the File Manager answers an app key today: HTTP 200, inner 401.
    expect(
      await uploadToVtexFileManager(
        store,
        file,
        respond({ errors: [{ message: "Fail to save file" }] }),
      ),
    ).toEqual({ failure: "missing_permission" });
    expect(
      await uploadToVtexFileManager(store, file, respond({}, 403)),
    ).toEqual({ failure: "missing_permission" });
    expect(
      await uploadToVtexFileManager(
        store,
        file,
        respond({ errors: [{ message: "Invalid file format" }] }),
      ),
    ).toEqual({ failure: "failed" });
    expect(
      await uploadToVtexFileManager(store, file, respond("bad gateway", 502)),
    ).toEqual({ failure: "failed" });
    expect(
      await uploadToVtexFileManager(store, file, (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch),
    ).toEqual({ failure: "failed" });
  });

  it("refuses a file URL that is not https", async () => {
    expect(
      await uploadToVtexFileManager(
        store,
        file,
        respond({ data: { uploadFile: { fileUrl: "javascript:alert(1)" } } }),
      ),
    ).toEqual({ failure: "failed" });
  });
});
