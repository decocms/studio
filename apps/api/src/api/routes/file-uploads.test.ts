import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import type { FileConfigContext } from "@/file-storage/file-config-s3";
import { headObjectContentType } from "@/file-storage/file-config-s3";
import { createFileUploadRoutes } from "./file-uploads";

/** A minimal S3: PUT stores an object, HEAD/GET read it back. */
const objects = new Map<
  string,
  { body: Uint8Array<ArrayBuffer>; contentType: string }
>();
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const key = decodeURIComponent(
        new URL(req.url).pathname.replace(/^\/bucket\//, ""),
      );
      if (req.method === "PUT") {
        objects.set(key, {
          body: new Uint8Array(await req.arrayBuffer()),
          contentType: req.headers.get("content-type") ?? "",
        });
        return new Response(null, { headers: { etag: '"etag"' } });
      }
      const obj = objects.get(key);
      if (!obj) return new Response(null, { status: 404 });
      const headers = { "content-type": obj.contentType };
      if (req.method === "HEAD") return new Response(null, { headers });
      return new Response(obj.body, { headers });
    },
  });
});

afterAll(() => server.stop(true));

function fileConfig(
  info: Partial<FileConfigContext["info"]> = {},
): FileConfigContext {
  return {
    info: {
      id: "fcfg_test",
      organizationId: "org-1",
      name: "assets",
      description: null,
      bucket: "bucket",
      region: "us-east-1",
      endpoint: `http://localhost:${server.port}`,
      forcePathStyle: true,
      prefix: "site/",
      publicUrlBase: "https://assets.example.com",
      credentialType: "static",
      refreshUrl: null,
      siteSlug: null,
      createdBy: "user-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedBy: "user-1",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ...info,
    },
    credentials: { type: "static", accessKeyId: "a", secretAccessKey: "b" },
  };
}

/** What the org's storage holds for the VTEX tests; the defaults leave VTEX out. */
interface Setup {
  config?: FileConfigContext;
  flags?: Record<string, unknown>;
  project?: {
    organization_id: string;
    metadata: { siteSlug?: string };
    connections: { connection_id: string }[];
  };
  connections?: Record<string, unknown>;
}

function createApp(setup: Setup = {}) {
  const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
  app.use("*", async (c, next) => {
    c.set("studioContext", {
      auth: { user: { id: "user-1" } },
      organization: { id: "org-1", slug: "acme" },
      access: { check: async () => {} },
      storage: {
        orgFileConfigs: {
          resolveById: async () => setup.config ?? fileConfig(),
        },
        orgSites: { isOwnedBy: async () => true },
        organizationSettings: { get: async () => ({ flags: setup.flags }) },
        virtualMcps: { findById: async () => setup.project ?? null },
        connections: {
          findById: async (id: string) => setup.connections?.[id] ?? null,
        },
      },
    } as unknown as StudioContext);
    await next();
  });
  app.route("/", createFileUploadRoutes());
  return app;
}

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const SVG = new TextEncoder().encode(
  '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>',
);

async function upload(
  query: string,
  body: Uint8Array<ArrayBuffer>,
  contentType: string,
  setup?: Setup,
) {
  const res = await createApp(setup).request(
    `/file-configs/fcfg_test/upload?${query}`,
    {
      method: "POST",
      headers: {
        "content-type": contentType,
        "content-length": String(body.byteLength),
      },
      body,
    },
  );
  // A rejection is an HTTPException, answered as plain text.
  const json = res.ok
    ? ((await res.json()) as {
        key: string;
        publicUrl: string;
        contentType: string;
        vtex?: string;
      })
    : null;
  return { status: res.status, json: json! };
}

describe("POST /file-configs/:id/upload", () => {
  for (const [name, bytes, type, ext] of [
    ["logo.svg", SVG, "image/svg+xml", "svg"],
    ["hero.png", PNG, "image/png", "png"],
    ["photo.jpg", JPEG, "image/jpeg", "jpg"],
  ] as const) {
    it(`stores ${name} as <id>.${ext} with ${type}`, async () => {
      const { status, json } = await upload(
        `filename=${encodeURIComponent(name)}`,
        bytes,
        type,
      );
      expect(status).toBe(200);
      expect(json.key).toMatch(
        new RegExp(`^site/\\d{4}/\\d{2}/[0-9a-f-]{36}-[a-z]+\\.${ext}$`),
      );
      expect(json.contentType).toBe(type);
      const stored = objects.get(json.key)!;
      expect(stored.contentType).toBe(type);
      expect(stored.body).toEqual(bytes);
    });
  }

  it("types an SVG from its bytes when the browser sends no type", async () => {
    const { status, json } = await upload(
      "filename=logo",
      SVG,
      "application/octet-stream",
    );
    expect(status).toBe(200);
    expect(json.key).toEndWith("-logo.svg");
    expect(objects.get(json.key)!.contentType).toBe("image/svg+xml");
  });

  it("corrects a header and an extension the bytes contradict", async () => {
    const { status, json } = await upload(
      "filename=banner.jpg",
      PNG,
      "image/jpeg",
    );
    expect(status).toBe(200);
    expect(json.key).toEndWith("-banner.png");
    expect(objects.get(json.key)!.contentType).toBe("image/png");
  });

  it("refuses an image type the bytes do not back", async () => {
    const html = new TextEncoder().encode("<html><script></script></html>");
    const { status } = await upload("filename=x.svg", html, "image/svg+xml");
    expect(status).toBe(400);
  });

  it("refuses unknown bytes sent without a type", async () => {
    const { status } = await upload(
      "filename=blob",
      new Uint8Array([1, 2, 3, 4]),
      "application/octet-stream",
    );
    expect(status).toBe(400);
  });

  it("keeps text types the bytes cannot prove", async () => {
    const csv = new TextEncoder().encode("a,b\n1,2\n");
    const { status, json } = await upload("filename=data", csv, "text/csv");
    expect(status).toBe(200);
    expect(json.key).toEndWith("-data.csv");
    expect(objects.get(json.key)!.contentType).toBe("text/csv");
  });

  it("still reads and replaces a legacy key with no extension", async () => {
    const legacy = "site/2025/01/0b6c1f9e-7d3a-4f52-9a10-3c2e8d5b7a41";
    objects.set(legacy, { body: SVG, contentType: "image/svg+xml" });
    expect(
      await headObjectContentType({ ctx: fileConfig(), key: legacy }),
    ).toBe("image/svg+xml");

    const { status, json } = await upload(
      `replace=${encodeURIComponent(legacy)}`,
      SVG,
      "application/octet-stream",
    );
    expect(status).toBe(200);
    expect(json.key).toBe(legacy);
    expect(objects.get(legacy)!.contentType).toBe("image/svg+xml");
  });
});

describe("POST /file-configs/:id/upload?project= (VTEX store)", () => {
  const store = {
    app_id: "deco/vtex",
    app_name: "vtex",
    status: "active",
    connection_token: null,
    configuration_state: {
      accountName: "storea",
      appKey: "synthetic-key",
      appToken: "synthetic-token",
    },
  };
  // A function: the bucket's endpoint exists once the mock S3 is up.
  const ready = (): Setup => ({
    config: fileConfig({ credentialType: "managed", siteSlug: "storefront" }),
    flags: { cms_vtex_media_upload: true },
    project: {
      organization_id: "org-1",
      metadata: { siteSlug: "storefront" },
      connections: [{ connection_id: "conn-vtex" }],
    },
    connections: { "conn-vtex": store },
  });
  const STORED = "hero-1a2b3c4d___0123456789abcdef0123456789abcdef";
  const fileUrl = `https://storea.vtexassets.com/assets/vendor.deco-media/images/${STORED}.png`;

  const realFetch = globalThis.fetch;
  let vtexCalls = 0;
  let vtexRequest: Request | null = null;
  function vtexAnswers(body: unknown, status = 200) {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!new URL(url).hostname.endsWith(".myvtex.com")) {
        return realFetch(input, init);
      }
      vtexCalls++;
      vtexRequest = new Request(input, init);
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  }
  afterEach(() => {
    globalThis.fetch = realFetch;
    vtexCalls = 0;
    vtexRequest = null;
  });

  it("stores an image in the project's VTEX store", async () => {
    vtexAnswers({ url: fileUrl });
    const { status, json } = await upload(
      "filename=hero.png&project=proj-1",
      PNG,
      "image/png",
      ready(),
    );
    expect(status).toBe(200);
    expect(json.publicUrl).toBe(fileUrl);
    expect(vtexRequest!.url).toBe(
      "https://storea.myvtex.com/_v/deco-media/upload",
    );
    expect(json.vtex).toBe("uploaded");
    expect(objects.has(json.key)).toBe(false);
  });

  it("saves to the bucket and says why when VTEX refuses the key", async () => {
    vtexAnswers({ error: "unauthorized", reason: "rejected" }, 401);
    const { status, json } = await upload(
      "filename=hero.png&project=proj-1",
      PNG,
      "image/png",
      ready(),
    );
    expect(status).toBe(200);
    expect(json.vtex).toBe("missing_permission");
    expect(json.publicUrl).toStartWith("https://assets.example.com/");
    expect(objects.get(json.key)!.body).toEqual(PNG);
  });

  const mp4 = new Uint8Array([
    0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  ]);

  it("stores a video in the VTEX store behind deco-media's video route", async () => {
    vtexAnswers({
      url: `https://storea.myvtex.com/_v/deco-media/video/${STORED}.mp4`,
      fileUrl: `https://storea.vtexassets.com/assets/vendor.deco-media/videos/${STORED}.mp4`,
    });
    const { status, json } = await upload(
      "filename=clip.mp4&project=proj-1",
      mp4,
      "video/mp4",
      ready(),
    );
    expect(status).toBe(200);
    expect(json.vtex).toBe("uploaded");
    expect(json.publicUrl).toBe(
      `https://storea.myvtex.com/_v/deco-media/video/${STORED}.mp4`,
    );
    expect(objects.has(json.key)).toBe(false);
  });

  it("saves a video VTEX finds too large to the bucket, bytes intact", async () => {
    vtexAnswers({ error: "too_large" }, 413);
    const { json } = await upload(
      "filename=clip.mp4&project=proj-1",
      mp4,
      "video/mp4",
      ready(),
    );
    expect(json.vtex).toBe("too_large");
    expect(objects.get(json.key)!.body).toEqual(mp4);
  });

  it("sends a document to the bucket without a VTEX note", async () => {
    vtexAnswers({});
    const pdf = new TextEncoder().encode("%PDF-1.4\n%synthetic");
    const { status, json } = await upload(
      "filename=doc.pdf&project=proj-1",
      pdf,
      "application/pdf",
      ready(),
    );
    expect(status).toBe(200);
    expect(json.vtex).toBeUndefined();
    expect(vtexCalls).toBe(0);
  });

  it("tells the editor VTEX does not take an image type it refuses", async () => {
    vtexAnswers({});
    const avif = new Uint8Array([
      0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
    ]);
    const { status, json } = await upload(
      "filename=hero.avif&project=proj-1",
      avif,
      "image/avif",
      ready(),
    );
    expect(status).toBe(200);
    expect(json.vtex).toBe("unsupported_type");
    expect(vtexCalls).toBe(0);
  });

  for (const [name, setup] of [
    ["the flag is off", (r: Setup): Setup => ({ ...r, flags: {} })],
    [
      "the bucket is the client's own",
      (r: Setup): Setup => ({
        ...r,
        config: fileConfig({ siteSlug: "storefront" }),
      }),
    ],
    [
      "the project belongs to another site",
      (r: Setup): Setup => ({
        ...r,
        project: { ...r.project!, metadata: { siteSlug: "other" } },
      }),
    ],
    [
      "the project belongs to another org",
      (r: Setup): Setup => ({
        ...r,
        project: { ...r.project!, organization_id: "org-2" },
      }),
    ],
    [
      "the project has two VTEX stores",
      (r: Setup): Setup => ({
        ...r,
        project: {
          ...r.project!,
          connections: [
            { connection_id: "conn-vtex" },
            { connection_id: "conn-2" },
          ],
        },
        connections: { "conn-vtex": store, "conn-2": store },
      }),
    ],
  ] as const) {
    it(`leaves VTEX out when ${name}`, async () => {
      vtexAnswers({ url: fileUrl });
      const { status, json } = await upload(
        "filename=hero.png&project=proj-1",
        PNG,
        "image/png",
        setup(ready()),
      );
      expect(status).toBe(200);
      expect(json.vtex).toBeUndefined();
      expect(vtexCalls).toBe(0);
      expect(objects.get(json.key)!.body).toEqual(PNG);
    });
  }
});

describe("DELETE /vtex-media/file", () => {
  const STORED = "hero-1a2b3c4d___0123456789abcdef0123456789abcdef";
  const fileUrl = `https://storea.vtexassets.com/assets/vendor.deco-media/images/${STORED}.png`;
  const setup: Setup = {
    project: {
      organization_id: "org-1",
      metadata: {},
      connections: [{ connection_id: "conn-vtex" }],
    },
    connections: {
      "conn-vtex": {
        app_id: "deco/vtex",
        app_name: "vtex",
        status: "active",
        connection_token: null,
        configuration_state: {
          accountName: "storea",
          appKey: "synthetic-key",
          appToken: "synthetic-token",
        },
      },
    },
  };
  const realFetch = globalThis.fetch;
  let deleted: string[] = [];
  function vtexAnswers(status: number) {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const req = new Request(input, init);
      deleted.push(`${req.method} ${req.url}`);
      return new Response(null, { status });
    }) as typeof fetch;
  }
  afterEach(() => {
    globalThis.fetch = realFetch;
    deleted = [];
  });
  const remove = (url: string, s: Setup = setup) =>
    createApp(s).request(
      `/vtex-media/file?project=proj-1&url=${encodeURIComponent(url)}`,
      { method: "DELETE" },
    );

  it("deletes a file Studio uploaded, through deco-media", async () => {
    vtexAnswers(204);
    const res = await remove(fileUrl);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "deleted" });
    expect(deleted).toEqual([
      `DELETE https://storea.myvtex.com/_v/deco-media/file/${STORED}.png`,
    ]);
  });

  it("refuses a URL Studio did not upload, or another org's project", async () => {
    vtexAnswers(204);
    for (const [url, s] of [
      [
        fileUrl.replace("vendor.deco-media", "vtex.file-manager-graphql"),
        setup,
      ],
      [fileUrl.replace("storea.", "storeb."), setup],
      [
        fileUrl,
        { ...setup, project: { ...setup.project!, organization_id: "org-2" } },
      ],
    ] as const) {
      expect((await remove(url, s)).status).toBe(400);
    }
    expect(deleted).toEqual([]);
  });

  it("says when VTEX refuses the key", async () => {
    vtexAnswers(401);
    expect((await remove(fileUrl)).status).toBe(403);
  });
});
