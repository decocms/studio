import { describe, expect, it } from "bun:test";
// Load the tool registry first: the channels tools reach it through their
// imports, and importing them on their own hits that cycle.
import "@/tools";
import { CHANNELS_SHARE_KEY_CREATE } from "./index";

/** Better Auth's API key plugin refuses keys longer than 365 days. */
describe("CHANNELS_SHARE_KEY_CREATE expires_in_days", () => {
  const parse = (expires_in_days: number) =>
    CHANNELS_SHARE_KEY_CREATE.inputSchema.safeParse({
      name: "share",
      label_value_ids: ["chlv_1"],
      expires_in_days,
    });

  it("accepts up to 365 days and rejects longer", () => {
    expect(parse(365).success).toBe(true);
    expect(parse(366).success).toBe(false);
  });
});
