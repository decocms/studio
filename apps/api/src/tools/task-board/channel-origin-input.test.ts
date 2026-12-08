import { describe, expect, it } from "bun:test";
import { importBodySchema } from "@/api/routes/task-board-import";
import { TASK_BOARD_ITEM_CREATE } from "./create";
import { TASK_BOARD_ITEM_UPDATE } from "./update";

/**
 * A card's channel origin decides which conversation its result is posted to,
 * so no tool or import input may carry it: only dispatcher code writes it.
 */
const origin = {
  conn: "conn_b",
  conv: "spaces/BBB",
  msg: "msg_b",
  author: null,
  thread: null,
};
const smuggled = { channel_origin: origin, channelOrigin: origin };

describe("channel origin is not tool input", () => {
  it("TASK_BOARD_ITEM_CREATE drops it", () => {
    const parsed = TASK_BOARD_ITEM_CREATE.inputSchema.parse({
      title: "t",
      ...smuggled,
    });
    expect(parsed).not.toHaveProperty("channel_origin");
    expect(parsed).not.toHaveProperty("channelOrigin");
  });

  it("TASK_BOARD_ITEM_UPDATE drops it", () => {
    const parsed = TASK_BOARD_ITEM_UPDATE.inputSchema.parse({
      id: "board_1",
      ...smuggled,
    });
    expect(parsed).not.toHaveProperty("channel_origin");
    expect(parsed).not.toHaveProperty("channelOrigin");
  });

  it("the task-board import drops it", () => {
    const parsed = importBodySchema.parse({
      items: [{ title: "t", ...smuggled }],
    });
    expect(parsed.items[0]).not.toHaveProperty("channel_origin");
    expect(parsed.items[0]).not.toHaveProperty("channelOrigin");
  });
});
