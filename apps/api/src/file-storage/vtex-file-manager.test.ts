import { describe, expect, it } from "bun:test";
import {
  decoMediaFileName,
  deleteFromVtexFileManager,
  pickProjectVtexStore,
  uploadToVtexFileManager,
  VTEX_MAX_IMAGE_BYTES,
  VTEX_MAX_VIDEO_BYTES,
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
  it("lets deco-media's types through up to its caps", () => {
    expect(vtexSkipReason("image/png", 10)).toBeNull();
    expect(
      vtexSkipReason("image/jpeg; charset=x", VTEX_MAX_IMAGE_BYTES),
    ).toBeNull();
    expect(vtexSkipReason("image/png", VTEX_MAX_IMAGE_BYTES + 1)).toBe(
      "too_large",
    );
    expect(vtexSkipReason("video/mp4", VTEX_MAX_VIDEO_BYTES)).toBeNull();
    expect(vtexSkipReason("video/webm", VTEX_MAX_VIDEO_BYTES + 1)).toBe(
      "too_large",
    );
    expect(vtexSkipReason("image/avif", 10)).toBe("unsupported_type");
    expect(vtexSkipReason("video/quicktime", 10)).toBe("unsupported_type");
  });
});

describe("vtexUploadFailure", () => {
  it("maps deco-media's statuses to what the editor is told", () => {
    expect(vtexUploadFailure(401)).toBe("missing_permission");
    expect(vtexUploadFailure(403)).toBe("missing_permission");
    expect(vtexUploadFailure(413)).toBe("too_large");
    expect(vtexUploadFailure(415)).toBe("unsupported_type");
    // 404: the app is not installed on the account.
    expect(vtexUploadFailure(404)).toBe("failed");
    expect(vtexUploadFailure(502)).toBe("failed");
    expect(vtexUploadFailure(400)).toBe("failed");
  });
});

const store = {
  accountName: "storea",
  appKey: "synthetic-key",
  appToken: "synthetic-token",
};
const STORED = "hero-1a2b3c4d___0123456789abcdef0123456789abcdef";
const imageUrl = `https://storea.vtexassets.com/assets/vendor.deco-media/images/${STORED}.png`;
const respond = (body: unknown, status = 200) =>
  (async () =>
    new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("uploadToVtexFileManager", () => {
  const file = {
    bytes: new Uint8Array([1, 2, 3]),
    filename: "hero.png",
    contentType: "image/png",
  };

  it("posts the file and its name to deco-media on the account, with the key", async () => {
    let seen: Request | null = null;
    const result = await uploadToVtexFileManager(store, file, (async (
      input: string,
      init: RequestInit,
    ) => {
      seen = new Request(input, init);
      return new Response(JSON.stringify({ url: imageUrl }));
    }) as unknown as typeof fetch);
    expect(result).toEqual({ url: imageUrl });
    const req = seen as unknown as Request;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("https://storea.myvtex.com/_v/deco-media/upload");
    expect(req.headers.get("x-vtex-api-appkey")).toBe("synthetic-key");
    expect(req.headers.get("x-vtex-api-apptoken")).toBe("synthetic-token");
    const form = await req.formData();
    expect((form.get("file") as File).name).toBe("hero.png");
    expect(form.get("name")).toBe("hero.png");
  });

  it("stores a video's URL on deco-media's video route of myvtex.com", async () => {
    const video = { ...file, filename: "clip.mp4", contentType: "video/mp4" };
    const fileUrl = `https://storea.vtexassets.com/assets/vendor.deco-media/videos/${STORED}.mp4`;
    // Whatever host deco-media saw, the stored URL is pinned to myvtex.com.
    expect(
      await uploadToVtexFileManager(
        store,
        video,
        respond({
          url: `https://elsewhere.example/_v/deco-media/video/${STORED}.mp4`,
          fileUrl,
        }),
      ),
    ).toEqual({
      url: `https://storea.myvtex.com/_v/deco-media/video/${STORED}.mp4`,
    });
    expect(
      await uploadToVtexFileManager(
        store,
        video,
        respond({ url: "https://storea.myvtex.com/x/../../evil" }),
      ),
    ).toEqual({ failure: "failed" });
  });

  it("names each refusal apart from an outage", async () => {
    for (const [status, failure] of [
      [401, "missing_permission"],
      [413, "too_large"],
      [415, "unsupported_type"],
      [404, "failed"],
      [502, "failed"],
    ] as const) {
      expect(
        await uploadToVtexFileManager(
          store,
          file,
          respond({ error: "x" }, status),
        ),
      ).toEqual({ failure });
    }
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
        respond({ url: "javascript:alert(1)" }),
      ),
    ).toEqual({ failure: "failed" });
  });
});

describe("decoMediaFileName", () => {
  it("reads the name of a file deco-media stored on this account", () => {
    expect(decoMediaFileName(store, imageUrl)).toBe(`${STORED}.png`);
    expect(
      decoMediaFileName(
        store,
        `https://storea.myvtex.com/_v/deco-media/video/${STORED}.mp4`,
      ),
    ).toBe(`${STORED}.mp4`);
    // Transform params an editor added later do not change the file.
    expect(decoMediaFileName(store, `${imageUrl}?width=100`)).toBe(
      `${STORED}.png`,
    );
  });

  it("refuses other accounts, other folders and odd names", () => {
    for (const url of [
      imageUrl.replace("storea.", "storeb."),
      imageUrl.replace("vendor.deco-media", "vtex.file-manager-graphql"),
      imageUrl.replace("https:", "http:"),
      imageUrl.replace(STORED, "..%2Fother"),
      `https://storea.myvtex.com/_v/deco-media/file/${STORED}.mp4`,
      "not a url",
    ]) {
      expect(decoMediaFileName(store, url)).toBeNull();
    }
  });
});

describe("deleteFromVtexFileManager", () => {
  it("deletes through deco-media with the key", async () => {
    let seen: Request | null = null;
    const result = await deleteFromVtexFileManager(
      store,
      `${STORED}.png`,
      (async (input: string, init: RequestInit) => {
        seen = new Request(input, init);
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch,
    );
    expect(result).toBe("deleted");
    const req = seen as unknown as Request;
    expect(req.method).toBe("DELETE");
    expect(req.url).toBe(
      `https://storea.myvtex.com/_v/deco-media/file/${STORED}.png`,
    );
    expect(req.headers.get("x-vtex-api-appkey")).toBe("synthetic-key");
  });

  it("maps deco-media's answers", async () => {
    for (const [status, outcome] of [
      [404, "not_found"],
      [401, "missing_permission"],
      [400, "failed"],
      [502, "failed"],
    ] as const) {
      expect(
        await deleteFromVtexFileManager(store, "x", respond({}, status)),
      ).toBe(outcome);
    }
  });
});
