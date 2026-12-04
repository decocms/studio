import { describe, expect, it } from "bun:test";

/** The bin is extensionless CJS, so `require` reaches its pure helper. */
const { describe: line } = require("./image/bin/preview-status") as {
  describe: (status: {
    server?: string;
    phase?: string;
    port?: number;
    error?: string;
  }) => string;
};

describe("preview-status", () => {
  it("gives the address of a running server and says not to start another", () => {
    const text = line({ server: "running", phase: "running", port: 3000 });
    expect(text).toStartWith(
      "dev server: RUNNING at http://localhost:3000 (phase: running).",
    );
    expect(text).toContain("do not start another server");
  });

  it("says to wait while the server is still coming up", () => {
    const text = line({ server: "starting", phase: "installing", port: 0 });
    expect(text).toStartWith("dev server: STARTING (phase: installing).");
    expect(text).not.toContain("localhost");
  });

  it("says the chat has no live preview when Studio runs no server", () => {
    const text = line({ server: "none", phase: "idle", port: 0 });
    expect(text).toStartWith("dev server: NONE (phase: idle).");
    expect(text).toContain("no live preview");
  });

  it("carries the daemon's error for a server that failed to start", () => {
    expect(
      line({ server: "failed", phase: "start-failed", error: "exit 1" }),
    ).toStartWith("dev server: FAILED (phase: start-failed): exit 1.");
  });

  it("does not guess at an answer it does not know", () => {
    expect(line({ server: "later" })).toStartWith("dev server: UNKNOWN");
  });
});
