import { describe, expect, test } from "bun:test";
import { ToolCallSchema, ToolsAllowlistSchema } from "./trigger-schema";

describe("ToolsAllowlistSchema", () => {
  test("accepts a small tools allowlist", () => {
    expect(ToolsAllowlistSchema.safeParse(["FOO", "BAR"]).success).toBe(true);
  });

  test("rejects more than 200 entries", () => {
    const tools = Array.from({ length: 201 }, (_, i) => `TOOL_${i}`);
    expect(ToolsAllowlistSchema.safeParse(tools).success).toBe(false);
  });

  test("rejects a tool name over the string length cap", () => {
    expect(ToolsAllowlistSchema.safeParse(["a".repeat(201)]).success).toBe(
      false,
    );
  });
});

describe("ToolCallSchema", () => {
  const ok = { connection_id: "conn_1", tool: "send_report" };

  test("defaults arguments to an empty object", () => {
    expect(ToolCallSchema.parse(ok).arguments).toEqual({});
  });

  test("rejects an empty or blank tool name", () => {
    expect(ToolCallSchema.safeParse({ ...ok, tool: "  " }).success).toBe(false);
  });

  test("rejects arguments that are not an object", () => {
    expect(ToolCallSchema.safeParse({ ...ok, arguments: [1] }).success).toBe(
      false,
    );
    expect(ToolCallSchema.safeParse({ ...ok, arguments: "x" }).success).toBe(
      false,
    );
  });

  test("rejects arguments over the size cap", () => {
    const arguments_ = { blob: "a".repeat(16 * 1024) };
    expect(
      ToolCallSchema.safeParse({ ...ok, arguments: arguments_ }).success,
    ).toBe(false);
  });
});
