import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { createNativeChannelRateLimit } from "./native-channel-rate-limit";

function appWith(limits: { perConnection: number; perIp: number }) {
  const clock = { now: 1_800_000_000_000 };
  const app = new Hono();
  app.use(
    "/api/_channels/native/*",
    createNativeChannelRateLimit(limits, () => clock.now),
  );
  app.post("/api/_channels/native/:source/:connectionId/webhook", (c) =>
    c.json({ ok: true }),
  );
  app.get("/api/_channels/native/chat/oauth/callback", (c) =>
    c.json({ ok: true }),
  );
  const post = (connectionId: string, ip = "203.0.113.1") =>
    app.request(`/api/_channels/native/chat/${connectionId}/webhook`, {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
    });
  return { app, clock, post };
}

describe("native channel rate limit", () => {
  it("caps one connection's webhook a minute, whatever the IP", async () => {
    const { post } = appWith({ perConnection: 2, perIp: 100 });
    expect((await post("conn_a", "203.0.113.1")).status).toBe(200);
    expect((await post("conn_a", "203.0.113.2")).status).toBe(200);
    const refused = await post("conn_a", "203.0.113.3");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(await refused.json()).toEqual({ error: "Too many requests" });
    // Another connection has its own window.
    expect((await post("conn_b", "203.0.113.3")).status).toBe(200);
  });

  it("caps one IP across connections and the callback", async () => {
    const { app, post } = appWith({ perConnection: 100, perIp: 3 });
    expect((await post("conn_a")).status).toBe(200);
    expect((await post("conn_b")).status).toBe(200);
    const callback = () =>
      app.request("/api/_channels/native/chat/oauth/callback", {
        headers: { "cf-connecting-ip": "203.0.113.1" },
      });
    expect((await callback()).status).toBe(200);
    expect((await callback()).status).toBe(429);
    expect((await post("conn_c")).status).toBe(429);
    expect((await post("conn_c", "198.51.100.7")).status).toBe(200);
  });

  it("reads the IP as Better Auth does: a proxy's x-real-ip or a chain of hops is no client", async () => {
    const { app } = appWith({ perConnection: 100, perIp: 1 });
    const callback = (headers: Record<string, string>) =>
      app.request("/api/_channels/native/chat/oauth/callback", { headers });
    // One address in x-forwarded-for is a client.
    expect((await callback({ "x-forwarded-for": "203.0.113.9" })).status).toBe(
      200,
    );
    expect((await callback({ "x-forwarded-for": "203.0.113.9" })).status).toBe(
      429,
    );
    // x-real-ip, or a chain, names no client: no per-IP bucket to share.
    for (let i = 0; i < 3; i++) {
      expect((await callback({ "x-real-ip": "10.0.0.1" })).status).toBe(200);
      expect(
        (await callback({ "x-forwarded-for": "203.0.113.5, 10.0.0.1" })).status,
      ).toBe(200);
    }
  });

  it("opens again when the minute is over", async () => {
    const { clock, post } = appWith({ perConnection: 1, perIp: 100 });
    expect((await post("conn_a")).status).toBe(200);
    clock.now += 30_000;
    const refused = await post("conn_a");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("30");
    clock.now += 30_000;
    expect((await post("conn_a")).status).toBe(200);
  });
});
