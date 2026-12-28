import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
  type ChannelIngestLimits,
  createChannelIngestRateLimit,
} from "./channel-ingest-rate-limit";

function appWith(limits: ChannelIngestLimits) {
  const clock = { now: 1_800_000_000_000 };
  const rateLimit = createChannelIngestRateLimit(limits, () => clock.now);
  const app = new Hono<{ Variables: { channelConnection: { id: string } } }>();
  // Stands for the token check, which runs before the limit.
  app.use("*", async (c, next) => {
    c.set("channelConnection", { id: c.req.header("x-connection") ?? "" });
    await next();
  });
  app.post("/events", rateLimit, async (c) => c.text(await c.req.text()));
  app.post("/uploads", rateLimit, async (c) => c.json(await c.req.json()));
  const post = (path: string, connection: string, body = "{}") =>
    app.request(path, {
      method: "POST",
      headers: { "x-connection": connection },
      body,
    });
  return { clock, post };
}

describe("channel ingestion rate limit", () => {
  it("caps one connection's requests a minute, events and uploads together", async () => {
    const { clock, post } = appWith({ requests: 2, bytes: 1000 });
    expect((await post("/events", "chan_a")).status).toBe(200);
    expect((await post("/uploads", "chan_a")).status).toBe(200);
    clock.now += 45_000;
    const refused = await post("/events", "chan_a");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("15");
    expect(await refused.json()).toEqual({ error: "Too many requests" });
    expect((await post("/uploads", "chan_a")).status).toBe(429);
    // Another connection has its own allowance.
    expect((await post("/events", "chan_b")).status).toBe(200);
    clock.now += 15_000;
    expect((await post("/events", "chan_a")).status).toBe(200);
  });

  it("caps the bytes of a minute, however few the requests", async () => {
    const { post } = appWith({ requests: 100, bytes: 25 });
    // Ten bytes in five characters: the bytes are what is stored.
    const body = "é".repeat(5);
    expect((await post("/events", "chan_a", body)).status).toBe(200);
    expect((await post("/events", "chan_a", body)).status).toBe(200);
    expect((await post("/events", "chan_a", body)).status).toBe(429);
    expect((await post("/events", "chan_b", body)).status).toBe(200);
  });

  it("leaves the body for the handler", async () => {
    const { post } = appWith({ requests: 100, bytes: 1000 });
    const body = JSON.stringify({ events: [{ type: "message.upsert" }] });
    expect(await (await post("/events", "chan_a", body)).text()).toBe(body);
    expect(await (await post("/uploads", "chan_a", body)).json()).toEqual(
      JSON.parse(body),
    );
  });
});
