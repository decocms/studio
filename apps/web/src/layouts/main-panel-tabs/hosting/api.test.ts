import { describe, expect, it } from "bun:test";
import {
  ApiError,
  isPendingDeploy,
  isUnauthorized,
  list,
  secretSaveOutcome,
  secretsAwaitingWorker,
  secretsMissingOnWorker,
  secretsPendingDeploy,
  secretStillOnWorker,
  validateHostname,
  type Secret,
} from "./api";

describe("validateHostname", () => {
  it("returns null for valid domains", () => {
    expect(validateHostname("example.com")).toBeNull();
    expect(validateHostname("www.example.com")).toBeNull();
    expect(validateHostname("sub.domain.example.com")).toBeNull();
    expect(validateHostname("EXAMPLE.COM")).toBeNull();
    expect(validateHostname("  example.com  ")).toBeNull();
  });

  it("returns null for empty string (checked by caller)", () => {
    expect(validateHostname("")).toBeNull();
  });

  it("rejects single-label domains without TLD", () => {
    const error = validateHostname("localhost");
    expect(error).not.toBeNull();
    expect(error).toContain("TLD");
  });

  it("rejects domains with too many characters", () => {
    const longDomain = "a".repeat(250) + ".com";
    const error = validateHostname(longDomain);
    expect(error).not.toBeNull();
    expect(error).toContain("too long");
  });

  it("rejects labels that are too long", () => {
    const longLabel = "a".repeat(64);
    const error = validateHostname(`${longLabel}.com`);
    expect(error).not.toBeNull();
    expect(error).toContain("too long");
  });

  it("rejects invalid characters", () => {
    expect(validateHostname("exam ple.com")).not.toBeNull();
    expect(validateHostname("exam@ple.com")).not.toBeNull();
    expect(validateHostname("exam_ple.com")).not.toBeNull();
  });

  it("rejects labels starting or ending with hyphen", () => {
    expect(validateHostname("-example.com")).not.toBeNull();
    expect(validateHostname("example-.com")).not.toBeNull();
    expect(validateHostname("example.-com")).not.toBeNull();
  });

  it("accepts hyphens in the middle of labels", () => {
    expect(validateHostname("my-domain.com")).toBeNull();
    expect(validateHostname("my-awesome-domain.co.uk")).toBeNull();
  });

  it("accepts numbers in labels", () => {
    expect(validateHostname("example123.com")).toBeNull();
    expect(validateHostname("123example.com")).toBeNull();
  });

  it("rejects consecutive/leading/trailing dots", () => {
    expect(validateHostname("example..com")).not.toBeNull();
    expect(validateHostname(".example.com")).not.toBeNull();
  });

  it("accepts a single trailing root dot", () => {
    expect(validateHostname("example.com.")).toBeNull();
  });

  it("rejects an IPv4-literal-shaped hostname (all-numeric TLD)", () => {
    expect(validateHostname("1.2.3.4")).not.toBeNull();
    expect(validateHostname("192.168.0.1")).not.toBeNull();
  });

  it("accepts a TLD that mixes letters and digits", () => {
    expect(validateHostname("example.co2")).toBeNull();
  });
});

describe("isUnauthorized", () => {
  it("is true for a 401 ApiError regardless of its message wording", () => {
    expect(isUnauthorized(new ApiError("Unauthorized", 401))).toBe(true);
    expect(isUnauthorized(new ApiError("Site not connected", 401))).toBe(true);
  });

  it("is false for a non-401 status, even if the message mentions 401", () => {
    expect(isUnauthorized(new ApiError("see error 401", 500))).toBe(false);
  });

  it("is false for a plain Error or non-error value", () => {
    expect(isUnauthorized(new Error("unauthorized"))).toBe(false);
    expect(isUnauthorized("unauthorized")).toBe(false);
  });
});

describe("secretSaveOutcome", () => {
  it("is saved when the worker got it, or the site has no worker", () => {
    expect(
      secretSaveOutcome({
        name: "EXAMPLE_KEY",
        workerSync: { status: "pushed" },
      }),
    ).toBe("saved");
    expect(
      secretSaveOutcome({
        name: "EXAMPLE_KEY",
        workerSync: { status: "skipped-no-cf-config" },
      }),
    ).toBe("saved");
    expect(secretSaveOutcome({ name: "EXAMPLE_KEY" })).toBe("saved");
  });

  it("is pending-deploy only for a failed push flagged pendingDeploy", () => {
    expect(
      secretSaveOutcome({
        name: "EXAMPLE_KEY",
        workerSync: { status: "failed", pendingDeploy: true },
      }),
    ).toBe("pending-deploy");
  });

  it("is not-on-worker for a failed push nothing will retry", () => {
    expect(
      secretSaveOutcome({
        name: "EXAMPLE_KEY",
        workerSync: { status: "failed" },
      }),
    ).toBe("not-on-worker");
    // Only the literal `true` promises a retry.
    for (const pendingDeploy of [false, "true", 1, null]) {
      expect(
        secretSaveOutcome({ workerSync: { status: "failed", pendingDeploy } }),
      ).toBe("not-on-worker");
    }
  });

  it("never reads a pending flag as a warning without the failed status", () => {
    expect(
      secretSaveOutcome({
        workerSync: { status: "pushed", pendingDeploy: true },
      }),
    ).toBe("saved");
  });

  it("is saved for a body that is not the expected shape", () => {
    for (const body of [null, undefined, "", "failed", 0, [], {}]) {
      expect(secretSaveOutcome(body)).toBe("saved");
    }
    for (const workerSync of [null, "failed", 1, [], {}]) {
      expect(secretSaveOutcome({ workerSync })).toBe("saved");
    }
  });
});

describe("secretStillOnWorker", () => {
  it("is true only when the delete answer carries a failed workerSync", () => {
    expect(
      secretStillOnWorker({
        name: "EXAMPLE_KEY",
        deleted: true,
        workerSync: { status: "failed" },
      }),
    ).toBe(true);
  });

  it("is false for a clean delete or an unexpected body", () => {
    expect(secretStillOnWorker({ name: "EXAMPLE_KEY", deleted: true })).toBe(
      false,
    );
    expect(secretStillOnWorker({ workerSync: { status: "removed" } })).toBe(
      false,
    );
    for (const body of [null, undefined, "failed", {}, { workerSync: null }]) {
      expect(secretStillOnWorker(body)).toBe(false);
    }
  });
});

describe("secretsMissingOnWorker", () => {
  it("names only the secrets the list reports as missing", () => {
    expect(
      secretsMissingOnWorker([
        { name: "ON_WORKER", workerSync: "synced" },
        { name: "OUT_A", workerSync: "missing" },
        { name: "BUILD_ONLY", scope: "build" },
        { name: "BOUND_OUT_OF_BAND", origin: "worker" },
        { name: "OUT_B", workerSync: "missing" },
      ]),
    ).toEqual(["OUT_A", "OUT_B"]);
    expect(secretsMissingOnWorker([])).toEqual([]);
  });
});

/** Rows as they arrive: the list answer's JSON, read the way the tab reads it. */
const rows = (json: string) => list<Secret>(JSON.parse(json), "secrets");

describe("secretsPendingDeploy", () => {
  it("names the secrets the list flags, whatever their workerSync", () => {
    const secrets: Secret[] = [
      { name: "NEW_WAITING", workerSync: "missing", pendingDeploy: true },
      { name: "CHANGED_WAITING", workerSync: "synced", pendingDeploy: true },
      { name: "WORKER_UNREADABLE", pendingDeploy: true },
      { name: "OUT_OF_WORKER", workerSync: "missing" },
      { name: "ON_WORKER", workerSync: "synced" },
    ];
    expect(secretsPendingDeploy(secrets)).toEqual([
      "NEW_WAITING",
      "CHANGED_WAITING",
      "WORKER_UNREADABLE",
    ]);
    expect(secretsPendingDeploy([])).toEqual([]);
  });

  it("is empty for an older control-plane, which never sends the field", () => {
    expect(
      secretsPendingDeploy([
        { name: "ON_WORKER", workerSync: "synced" },
        { name: "OUT_OF_WORKER", workerSync: "missing" },
      ]),
    ).toEqual([]);
  });

  it("counts only the literal true", () => {
    const secrets = rows(
      JSON.stringify({
        secrets: [
          { name: "FALSE", pendingDeploy: false },
          { name: "STRING", pendingDeploy: "true" },
          { name: "ONE", pendingDeploy: 1 },
          { name: "NULL", pendingDeploy: null },
          { name: "OBJECT", pendingDeploy: {} },
          { name: "TRUE", pendingDeploy: true },
        ],
      }),
    );
    expect(secrets.map(isPendingDeploy)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(secretsPendingDeploy(secrets)).toEqual(["TRUE"]);
  });
});

describe("secretsAwaitingWorker", () => {
  it("holds while a secret is out of the worker or waiting for a deploy", () => {
    expect(
      secretsAwaitingWorker([{ name: "OUT", workerSync: "missing" }]),
    ).toBe(true);
    expect(
      secretsAwaitingWorker([
        { name: "CHANGED", workerSync: "synced", pendingDeploy: true },
      ]),
    ).toBe(true);
    expect(secretsAwaitingWorker([{ name: "A", pendingDeploy: true }])).toBe(
      true,
    );
  });

  it("is over once neither remains", () => {
    expect(
      secretsAwaitingWorker([
        { name: "ON_WORKER", workerSync: "synced" },
        { name: "BUILD_ONLY", scope: "build" },
        { name: "BOUND_OUT_OF_BAND", origin: "worker" },
      ]),
    ).toBe(false);
    expect(secretsAwaitingWorker([])).toBe(false);
    expect(
      secretsAwaitingWorker(
        rows('{"secrets":[{"name":"A","pendingDeploy":"true"}]}'),
      ),
    ).toBe(false);
  });
});
