import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import type { FileConfigContext } from "@/file-storage/file-config-s3";
import { headObjectContentType } from "@/file-storage/file-config-s3";
import { getSettings, setGlobalSettings } from "../../settings";
import { createFileUploadRoutes } from "./file-uploads";

/** A minimal S3: PUT stores an object, HEAD/GET read it back. */
const objects = new Map<
  string,
  { body: Uint8Array<ArrayBuffer>; contentType: string }
>();
let server: ReturnType<typeof Bun.serve>;
const originalSettings = getSettings();

beforeAll(() => {
  // The fake S3 listens on loopback, which the endpoint guard refuses unless private URLs are allowed.
  setGlobalSettings({ ...originalSettings, mcpAllowPrivateUrls: true });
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

afterAll(() => {
  setGlobalSettings(originalSettings);
  server.stop(true);
});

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
  project?: {
    organization_id: string;
    metadata: { siteSlug?: string; vtexMediaUpload?: boolean };
    connections: { connection_id: string }[];
  };
  connections?: Record<string, unknown>;
  vtexTool?: (
    connection: unknown,
    ctx: unknown,
    bytes: Uint8Array,
    filename: string,
  ) => Promise<Response>;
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
        virtualMcps: { findById: async () => setup.project ?? null },
        connections: {
          findById: async (id: string) => setup.connections?.[id] ?? null,
        },
      },
    } as unknown as StudioContext);
    await next();
  });
  app.route(
    "/",
    createFileUploadRoutes({
      sendVtexFile:
        setup.vtexTool ?? (async () => new Response(null, { status: 502 })),
    }),
  );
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
    id: "conn-vtex",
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
  const fileUrl =
    "https://storea.vtexassets.com/assets/vtex.file-manager-graphql/images/0b3c7a8e-1f2d-4c5b-9a6e-7d8f9e0a1b2c___0123456789abcdef0123456789abcdef.png";

  let calls: { bytes: Uint8Array; filename: string }[] = [];
  /** The VTEX connection's upload route answers `result`; every call is recorded. */
  function vtexAnswers(result: (() => Response) | Error) {
    calls = [];
    return async (
      _connection: unknown,
      _ctx: unknown,
      bytes: Uint8Array,
      filename: string,
    ) => {
      calls.push({ bytes, filename });
      if (result instanceof Error) throw result;
      return result();
    };
  }
  const stored = (url: string) => () => Response.json({ fileUrl: url });
  const refusal = (error: string) => () =>
    Response.json({ error }, { status: 403 });
  // A function: the bucket's endpoint exists once the mock S3 is up.
  const ready = (vtexTool: Setup["vtexTool"]): Setup => ({
    config: fileConfig({ credentialType: "managed", siteSlug: "storefront" }),
    project: {
      organization_id: "org-1",
      metadata: { siteSlug: "storefront", vtexMediaUpload: true },
      connections: [{ connection_id: "conn-vtex" }],
    },
    connections: { "conn-vtex": store },
    vtexTool,
  });

  it("stores an image in the project's VTEX store through the connection's tool", async () => {
    const { status, json } = await upload(
      "filename=hero.png&project=proj-1",
      PNG,
      "image/png",
      ready(vtexAnswers(stored(fileUrl))),
    );
    expect(status).toBe(200);
    expect(json.publicUrl).toBe(fileUrl);
    expect(json.vtex).toBe("uploaded");
    expect(objects.has(json.key)).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.filename).toEndWith(".png");
    expect(calls[0]!.bytes).toEqual(PNG);
  });

  it("saves to the bucket and says why when VTEX refuses the key", async () => {
    const { status, json } = await upload(
      "filename=hero.png&project=proj-1",
      PNG,
      "image/png",
      ready(
        vtexAnswers(
          refusal("VTEX File Manager upload failed: Fail to save file (403)"),
        ),
      ),
    );
    expect(status).toBe(200);
    expect(json.vtex).toBe("missing_permission");
    expect(json.publicUrl).toStartWith("https://assets.example.com/");
    expect(objects.get(json.key)!.body).toEqual(PNG);
  });

  it("saves to the bucket when the connection cannot be reached", async () => {
    const { json } = await upload(
      "filename=hero.png&project=proj-1",
      PNG,
      "image/png",
      ready(vtexAnswers(new Error("Tool VTEX_FILE_MANAGER_UPLOAD not found"))),
    );
    expect(json.vtex).toBe("failed");
    expect(objects.get(json.key)!.body).toEqual(PNG);
  });

  const mp4 = new Uint8Array([
    0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  ]);

  it("stores an MP4 in the VTEX store, behind the tool's video route", async () => {
    const videoUrl =
      "https://vtex.example.workers.dev/media/storea/0b3c7a8e-1f2d-4c5b-9a6e-7d8f9e0a1b2c___0123456789abcdef0123456789abcdef.mp4";
    const { status, json } = await upload(
      "filename=clip.mp4&project=proj-1",
      mp4,
      "video/mp4",
      ready(vtexAnswers(stored(videoUrl))),
    );
    expect(status).toBe(200);
    expect(json.vtex).toBe("uploaded");
    expect(json.publicUrl).toBe(videoUrl);
    expect(calls[0]!.filename).toEndWith(".mp4");
    expect(objects.has(json.key)).toBe(false);
  });

  it("keeps a video VTEX cannot take in the bucket, and says why", async () => {
    const webm = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81,
    ]);
    const { status, json } = await upload(
      "filename=clip.webm&project=proj-1",
      webm,
      "video/webm",
      ready(vtexAnswers(stored(fileUrl))),
    );
    expect(status).toBe(200);
    expect(json.vtex).toBe("unsupported_type");
    expect(calls).toHaveLength(0);
    expect(objects.get(json.key)!.body).toEqual(webm);
  });

  it("sends a document to the bucket without a VTEX note", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.4\n%synthetic");
    const { status, json } = await upload(
      "filename=doc.pdf&project=proj-1",
      pdf,
      "application/pdf",
      ready(vtexAnswers(stored(fileUrl))),
    );
    expect(status).toBe(200);
    expect(json.vtex).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("tells the editor VTEX does not take an image type it refuses", async () => {
    const avif = new Uint8Array([
      0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
    ]);
    const { status, json } = await upload(
      "filename=hero.avif&project=proj-1",
      avif,
      "image/avif",
      ready(vtexAnswers(stored(fileUrl))),
    );
    expect(status).toBe(200);
    expect(json.vtex).toBe("unsupported_type");
    expect(calls).toHaveLength(0);
  });

  it("goes to VTEX first into the client's own bucket too, which keeps the fallback", async () => {
    const own = (vtexTool: Setup["vtexTool"]): Setup => ({
      ...ready(vtexTool),
      config: fileConfig({ siteSlug: null }),
    });
    const sent = await upload(
      "filename=hero.png&project=proj-1",
      PNG,
      "image/png",
      own(vtexAnswers(stored(fileUrl))),
    );
    expect(sent.json.vtex).toBe("uploaded");
    expect(sent.json.publicUrl).toBe(fileUrl);

    const refused = await upload(
      "filename=hero.png&project=proj-1",
      PNG,
      "image/png",
      own(vtexAnswers(refusal("refused"))),
    );
    expect(refused.json.vtex).toBe("missing_permission");
    expect(objects.get(refused.json.key)!.body).toEqual(PNG);
  });

  for (const [name, setup] of [
    [
      "the project has VTEX media uploads off",
      (r: Setup): Setup => ({
        ...r,
        project: {
          ...r.project!,
          metadata: { ...r.project!.metadata, vtexMediaUpload: false },
        },
      }),
    ],
    [
      "the project belongs to another site",
      (r: Setup): Setup => ({
        ...r,
        project: {
          ...r.project!,
          metadata: { siteSlug: "other", vtexMediaUpload: true },
        },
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
      const { status, json } = await upload(
        "filename=hero.png&project=proj-1",
        PNG,
        "image/png",
        setup(ready(vtexAnswers(stored(fileUrl)))),
      );
      expect(status).toBe(200);
      expect(json.vtex).toBeUndefined();
      expect(calls).toHaveLength(0);
      expect(objects.get(json.key)!.body).toEqual(PNG);
    });
  }
});
