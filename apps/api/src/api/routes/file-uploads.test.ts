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

function fileConfig(): FileConfigContext {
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
    },
    credentials: { type: "static", accessKeyId: "a", secretAccessKey: "b" },
  };
}

function createApp() {
  const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
  app.use("*", async (c, next) => {
    c.set("studioContext", {
      auth: { user: { id: "user-1" } },
      organization: { id: "org-1", slug: "acme" },
      access: { check: async () => {} },
      storage: {
        orgFileConfigs: { resolveById: async () => fileConfig() },
        orgSites: { isOwnedBy: async () => true },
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
) {
  const res = await createApp().request(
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
    ? ((await res.json()) as { key: string; contentType: string })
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
