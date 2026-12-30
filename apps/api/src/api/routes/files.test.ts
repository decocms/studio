import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { StudioContext } from "@/core/studio-context";
import filesRoutes from "./files";

describe("GET /api/:org/files/*", () => {
  it("opens a personal folder only for its member", async () => {
    const app = new Hono<{ Variables: { studioContext: StudioContext } }>();
    app.use("*", async (c, next) => {
      c.set("studioContext", {
        auth: { user: { id: "user-1" } },
        organization: { id: "org-1", slug: "acme" },
        objectStorage: {
          presignedGetUrl: async () => "data:text/plain;base64,aGk=",
        },
      } as unknown as StudioContext);
      await next();
    });
    app.route("/api", filesRoutes);

    for (const [key, status] of [
      ["_fs/home/users/user-1/notes.md", 200],
      ["_fs/home/notes.md", 200],
      ["_fs/home/users/user-2/notes.md", 403],
      // Any spelling the storage reads as that folder.
      ["_fs/home/users%2Fuser-2/notes.md", 403],
    ] as const) {
      const res = await app.request(`/api/acme/files/${key}`);
      expect(res.status).toBe(status);
    }
  });
});
