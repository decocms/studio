import { describe, expect, it } from "bun:test";
import { storeDraftVia } from "./cms-store-drafts";

describe("storeDraftVia", () => {
  it("names how a draft was made", () => {
    expect(storeDraftVia("cli")).toBe("CLI");
    expect(storeDraftVia("token")).toBe("API");
    expect(storeDraftVia("studio-agent")).toBe("Studio");
    expect(storeDraftVia("editor")).toBe("Editor");
  });
});
