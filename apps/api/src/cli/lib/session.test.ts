import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { chmod, mkdtemp, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accessTokenFor,
  type Session,
  readSession,
  writeSession,
  clearSession,
  sessionPath,
} from "./session";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "deco-session-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sample: Session = {
  target: "https://studio.decocms.com",
  clientId: "client_abc",
  user: { sub: "u_1", email: "tlgimenes@gmail.com" },
  accessToken: "tok_abc",
  createdAt: "2026-05-04T12:00:00.000Z",
};

describe("writeSession + readSession", () => {
  it("round-trips a session object", async () => {
    await writeSession(dir, sample);
    expect(await readSession(dir)).toEqual(sample);
  });

  it("creates the data dir if it does not exist", async () => {
    const nested = join(dir, "nested", "deeper");
    await writeSession(nested, sample);
    expect(await readSession(nested)).toEqual(sample);
  });

  it("writes the file with mode 0600", async () => {
    await writeSession(dir, sample);
    const s = await stat(sessionPath(dir, sample.target));
    // Mask off the file-type bits and compare permission bits.
    expect(s.mode & 0o777).toBe(0o600);
  });

  it("forces mode 0600 even when overwriting an existing file with looser permissions", async () => {
    const path = sessionPath(dir, sample.target);
    // Pre-create the file with mode 0644 to simulate a broken prior state.
    await writeFile(path, "{}", { mode: 0o644 });
    await chmod(path, 0o644); // ensure 0644 even if writeFile honored mode
    const before = await stat(path);
    expect(before.mode & 0o777).toBe(0o644);

    await writeSession(dir, sample);

    const after = await stat(path);
    expect(after.mode & 0o777).toBe(0o600);
    expect(await readSession(dir)).toEqual(sample);
  });
});

describe("per-studio session keying", () => {
  const prod = sample;
  const stg: Session = {
    ...sample,
    target: "https://studio-stg.decocms.com",
    accessToken: "tok_stg",
  };

  it("keeps sessions for different studios side by side", async () => {
    await writeSession(dir, prod);
    await writeSession(dir, stg);
    expect(await readSession(dir, prod.target)).toEqual(prod);
    expect(await readSession(dir, stg.target)).toEqual(stg);
  });

  it("clears every studio's session when no target is given", async () => {
    await writeSession(dir, prod);
    await writeSession(dir, stg);
    await clearSession(dir);
    expect(await readSession(dir, prod.target)).toBeNull();
    expect(await readSession(dir, stg.target)).toBeNull();
  });

  it("clears only the targeted studio's session", async () => {
    await writeSession(dir, prod);
    await writeSession(dir, stg);
    await clearSession(dir, stg.target);
    expect(await readSession(dir, stg.target)).toBeNull();
    expect(await readSession(dir, prod.target)).toEqual(prod);
  });
});

describe("readSession", () => {
  it("prefers the default studio's session when no target is given", async () => {
    // "a.localhost" sorts before "studio.decocms.com" in the directory.
    const local = { ...sample, target: "http://a.localhost" };
    await writeSession(dir, local);
    await writeSession(dir, sample);
    expect(await readSession(dir)).toEqual(sample);
  });

  it("falls back to another studio's session when the default has none", async () => {
    const local = { ...sample, target: "http://a.localhost" };
    await writeSession(dir, local);
    expect(await readSession(dir)).toEqual(local);
  });

  it("returns null when the file does not exist", async () => {
    expect(await readSession(dir)).toBeNull();
  });

  it("returns null and does not throw when the file is malformed JSON", async () => {
    await writeFile(sessionPath(dir, sample.target), "not-json", {
      mode: 0o600,
    });
    expect(await readSession(dir)).toBeNull();
  });

  it("returns null when the file is missing required fields", async () => {
    await writeFile(
      sessionPath(dir, sample.target),
      JSON.stringify({ target: "x" }),
      { mode: 0o600 },
    );
    expect(await readSession(dir)).toBeNull();
  });

  it("returns null when expiresAt is not a number", async () => {
    await writeFile(
      sessionPath(dir, sample.target),
      JSON.stringify({ ...sample, expiresAt: "not-a-number" }),
      { mode: 0o600 },
    );
    expect(await readSession(dir, sample.target)).toBeNull();
  });

  it("returns null when refreshToken is not a string", async () => {
    await writeFile(
      sessionPath(dir, sample.target),
      JSON.stringify({ ...sample, refreshToken: 12345 }),
      { mode: 0o600 },
    );
    expect(await readSession(dir, sample.target)).toBeNull();
  });
});

describe("orgTokens", () => {
  const write = (session: unknown) =>
    writeFile(sessionPath(dir, sample.target), JSON.stringify(session), {
      mode: 0o600,
    });

  it("an old session file, with no orgTokens, loads as before", async () => {
    await write(sample);
    const session = await readSession(dir, sample.target);
    expect(session).toEqual(sample);
    expect(session).not.toHaveProperty("orgTokens");
  });

  it("round-trips a sandbox run's per-org tokens", async () => {
    const run: Session = {
      ...sample,
      orgTokens: {
        "example-org": { accessToken: "tok_org", expiresAt: 1_900_000_000 },
      },
    };
    await writeSession(dir, run);
    expect(await readSession(dir, sample.target)).toEqual(run);
  });

  for (const [label, orgTokens] of [
    ["a string", "tok_org"],
    ["an array", [{ accessToken: "tok_org" }]],
    ["null", null],
    ["a map of non-tokens", { "example-org": "tok_org", other: {} }],
    ["an empty token", { "example-org": { accessToken: "" } }],
  ] as const) {
    it(`ignores orgTokens that is ${label} and keeps the session`, async () => {
      await write({ ...sample, orgTokens });
      const session = await readSession(dir, sample.target);
      expect(session).toEqual(sample);
      expect(accessTokenFor(session!, "example-org")).toBe("tok_abc");
    });
  }

  it("keeps the valid entries and drops the rest", async () => {
    await write({
      ...sample,
      orgTokens: {
        "example-org": { accessToken: "tok_org", expiresAt: "soon" },
        broken: { accessToken: 42 },
      },
    });
    const session = await readSession(dir, sample.target);
    expect(session?.orgTokens).toEqual({
      "example-org": { accessToken: "tok_org" },
    });
  });

  it("accessTokenFor uses the org's own token, else accessToken", () => {
    const run: Session = {
      ...sample,
      orgTokens: { "example-org": { accessToken: "tok_org" } },
    };
    expect(accessTokenFor(run, "example-org")).toBe("tok_org");
    expect(accessTokenFor(run, "other-org")).toBe("tok_abc");
    expect(accessTokenFor(run, "toString")).toBe("tok_abc");
    expect(accessTokenFor(run, undefined)).toBe("tok_abc");
    expect(accessTokenFor(sample, "example-org")).toBe("tok_abc");
  });
});

describe("clearSession", () => {
  it("removes the session file", async () => {
    await writeSession(dir, sample);
    await clearSession(dir);
    expect(await readSession(dir)).toBeNull();
  });

  it("is a no-op when the file does not exist", async () => {
    await clearSession(dir);
    expect(await readSession(dir)).toBeNull();
  });
});
