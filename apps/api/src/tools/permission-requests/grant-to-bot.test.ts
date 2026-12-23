import { describe, expect, it } from "bun:test";
import { adminAlreadyChose } from "./grant-to-bot";

describe("adminAlreadyChose", () => {
  const id = "conn_example";

  it("leaves a connection the role never had to be granted", () => {
    expect(adminAlreadyChose(null, id, false)).toBe(false);
    expect(adminAlreadyChose({}, id, false)).toBe(false);
    expect(adminAlreadyChose({ conn_other: ["*"] }, id, false)).toBe(false);
  });

  it("keeps one it was given and no longer has", () => {
    expect(adminAlreadyChose({ self: ["X"] }, id, true)).toBe(true);
    expect(adminAlreadyChose(null, id, true)).toBe(true);
  });

  it("doesn't widen some of its tools, and lets a full grant be repeated", () => {
    expect(adminAlreadyChose({ [id]: ["LIST_ORDERS"] }, id, false)).toBe(true);
    expect(adminAlreadyChose({ [id]: ["*"] }, id, true)).toBe(false);
    expect(adminAlreadyChose({ [id]: ["*"] }, id, false)).toBe(false);
  });
});
