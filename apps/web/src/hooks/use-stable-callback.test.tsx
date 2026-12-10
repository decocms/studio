import { setupComponentTest } from "../../test/setup";
setupComponentTest();

import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "bun:test";
import { useStableCallback } from "./use-stable-callback.ts";

describe("useStableCallback", () => {
  it("keeps one identity across renders and calls the latest callback", () => {
    const calls: string[] = [];
    const { result, rerender } = renderHook(
      ({ label }: { label: string }) =>
        useStableCallback((value: number) => {
          calls.push(`${label}:${value}`);
          return value * 2;
        }),
      { initialProps: { label: "first" } },
    );
    const first = result.current;
    rerender({ label: "second" });
    expect(result.current).toBe(first);
    expect(result.current(21)).toBe(42);
    expect(calls).toEqual(["second:21"]);
  });

  it("stays undefined for a missing callback and comes back the same", () => {
    const fn = () => "called";
    const { result, rerender } = renderHook(
      ({ handler }: { handler?: () => string }) => useStableCallback(handler),
      { initialProps: { handler: fn as (() => string) | undefined } },
    );
    const stable = result.current;
    expect(stable?.()).toBe("called");
    rerender({ handler: undefined });
    expect(result.current).toBeUndefined();
    rerender({ handler: () => "again" });
    expect(result.current).toBe(stable);
    expect(result.current?.()).toBe("again");
  });
});
