import { describe, expect, it } from "bun:test";
import { frameUrlOrigin, OriginPinnedTransport } from "./origin-transport.ts";

describe("OriginPinnedTransport", () => {
  it("posts only to the app origin and accepts only its frame's messages", async () => {
    const sent: Array<[unknown, string]> = [];
    let listener: ((e: MessageEvent) => void) | undefined;
    const target = {
      postMessage: (m: unknown, o: string) => void sent.push([m, o]),
    } as unknown as Window;
    const events = {
      addEventListener: (_: string, l: (e: MessageEvent) => void) => {
        listener = l;
      },
      removeEventListener: () => {
        listener = undefined;
      },
    } as unknown as Window;
    const t = new OriginPinnedTransport(
      target,
      "https://editor.decocms.com",
      events,
    );
    const got: unknown[] = [];
    t.onmessage = (m) => void got.push(m);
    await t.start();
    const msg = { jsonrpc: "2.0", id: 1, result: {} } as const;
    await t.send(msg);
    expect(sent).toEqual([[msg, "https://editor.decocms.com"]]);

    const deliver = (e: Partial<MessageEvent>) => listener?.(e as MessageEvent);
    deliver({ origin: "https://evil.test", source: target, data: msg });
    deliver({ origin: "https://editor.decocms.com", source: null, data: msg });
    deliver({
      origin: "https://editor.decocms.com",
      source: target,
      data: { nope: 1 },
    });
    deliver({
      origin: "https://editor.decocms.com",
      source: target,
      data: msg,
    });
    expect(got).toEqual([msg]);

    await t.close();
    expect(listener).toBeUndefined();
  });
});

describe("frameUrlOrigin", () => {
  const frame = (attrs: Record<string, string>) => ({
    getAttribute: (n: string) => attrs[n] ?? null,
  });
  it("is the src origin for a URL frame", () => {
    expect(
      frameUrlOrigin(frame({ src: "https://editor.decocms.com/app" })),
    ).toBe("https://editor.decocms.com");
  });
  it("is null for a srcdoc frame", () => {
    expect(frameUrlOrigin(frame({ srcdoc: "<html></html>" }))).toBeNull();
    expect(frameUrlOrigin(frame({}))).toBeNull();
    expect(frameUrlOrigin(frame({ src: "about:blank" }))).toBeNull();
  });
});
