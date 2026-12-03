import { describe, expect, it } from "bun:test";
import { isPublicHttps } from "./notify-url";

describe("notify_url", () => {
  it("takes https on a public named host", () => {
    expect(isPublicHttps("https://bot.example.workers.dev/api/watch/1")).toBe(
      true,
    );
  });
  it("refuses http, IPs, localhost and internal names", () => {
    for (const u of [
      "http://bot.example.com/x",
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://localhost/x",
      "https://api.svc.cluster.local/x",
      "https://metadata/x",
    ])
      expect(isPublicHttps(u)).toBe(false);
  });
});
