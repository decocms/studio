import { describe, expect, it } from "bun:test";
import app from "./mcp-consent";

describe("GET /api/auth/custom/mcp-consent", () => {
  it("requires a session", async () => {
    const res = await app.request(
      "/?client_id=c1&redirect_uri=https%3A%2F%2Fclient.example%2Fcb",
    );
    expect(res.status).toBe(401);
  });

  it("no longer records consent itself", async () => {
    // The page posts to /api/auth/oauth2/consent with the signed query.
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "c1", scope: "openid" }),
    });
    expect(res.status).toBe(404);
  });
});
