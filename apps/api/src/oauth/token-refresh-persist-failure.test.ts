import {
  describe,
  it,
  expect,
  vi,
  mock,
  beforeEach,
  afterEach,
} from "bun:test";
import type { TokenRefreshResult } from "./refresh-access-token";
import type { StoredDownstreamToken } from "../storage/types";
import type { DownstreamTokenStorage } from "../storage/downstream-token";

// Narrow justified mock per TESTING.md: refreshAccessToken makes a real HTTP call.
const mockRefreshAccessToken =
  vi.fn<(...args: unknown[]) => Promise<TokenRefreshResult>>();
mock.module("./refresh-access-token", () => ({
  refreshAccessToken: mockRefreshAccessToken,
}));

const {
  refreshAndStore,
  clearRefreshBackoff,
  isRefreshBackedOff,
  setGrantRefreshStarter,
} = await import("./token-refresh");

const baseToken: StoredDownstreamToken = {
  id: "dtok_1",
  connectionId: "conn_persist_fail",
  accessToken: "old-access",
  refreshToken: "refresh-1",
  scope: null,
  expiresAt: null,
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
  clientId: "client-1",
  clientSecret: null,
  tokenEndpoint: "https://idp.example.com/token",
  version: "v1",
};

/** A store holding one grant. */
function fakeStorage(overrides: Partial<DownstreamTokenStorage> = {}) {
  let row: StoredDownstreamToken | null = baseToken;
  return {
    get: async () => row,
    replaceIfUnchanged: async (_read, data) => {
      row = { ...baseToken, ...data, version: "v2" };
      return true;
    },
    deleteIfUnchanged: async () => {
      row = null;
      return true;
    },
    ...overrides,
  } as Partial<DownstreamTokenStorage> as DownstreamTokenStorage;
}

const dbError = () => Promise.reject(new Error("db unavailable"));

beforeEach(() => {
  mockRefreshAccessToken.mockReset();
  mockRefreshAccessToken.mockResolvedValue({
    success: true,
    accessToken: "new-access",
    expiresIn: 3600,
  });
  clearRefreshBackoff();
});

describe("refreshAndStore — storage failures don't throw", () => {
  it("saves a refreshed token again when the first write fails", async () => {
    const storage = fakeStorage();
    const save = storage.replaceIfUnchanged;
    storage.replaceIfUnchanged = vi.fn(save).mockImplementationOnce(dbError);

    await expect(refreshAndStore(baseToken, storage)).resolves.toBe(
      "new-access",
    );
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it("returns null instead of rejecting when a refreshed token cannot be saved", async () => {
    const storage = fakeStorage({ replaceIfUnchanged: dbError });

    await expect(refreshAndStore(baseToken, storage)).resolves.toBeNull();
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it("returns null instead of rejecting when deleting a dead token fails", async () => {
    mockRefreshAccessToken.mockResolvedValue({
      success: false,
      permanent: true,
      error: "invalid_grant",
    });
    const storage = fakeStorage({ deleteIfUnchanged: dbError });

    await expect(refreshAndStore(baseToken, storage)).resolves.toBeNull();
  });

  it("returns null instead of rejecting when the new grant cannot be read", async () => {
    const storage = fakeStorage({
      get: vi
        .fn<DownstreamTokenStorage["get"]>(dbError)
        .mockResolvedValueOnce(baseToken),
    });

    await expect(refreshAndStore(baseToken, storage)).resolves.toBeNull();
  });

  it("stores a rejected expires_in as already-expired, not as never-expiring", async () => {
    mockRefreshAccessToken.mockResolvedValue({
      success: true,
      accessToken: "new-access",
      expiresInMalformed: true,
    });
    const storage = fakeStorage();

    await expect(refreshAndStore(baseToken, storage)).resolves.toBe(
      "new-access",
    );

    const stored = await storage.get(baseToken.connectionId);
    expect(stored?.expiresAt).toBeInstanceOf(Date);
    expect(Number(stored?.expiresAt)).toBeLessThanOrEqual(Date.now());
  });
});

describe("refreshAndStore — no result from the refresh queue", () => {
  beforeEach(() => {
    setGrantRefreshStarter(() => Promise.reject(new Error("no result")));
  });
  afterEach(() => {
    setGrantRefreshStarter(null);
  });

  it("does not refresh on its own", async () => {
    await expect(refreshAndStore(baseToken, fakeStorage())).resolves.toBeNull();
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    expect(isRefreshBackedOff(baseToken.connectionId)).toBe(true);
  });

  it("uses what another pod stored meanwhile", async () => {
    const storage = fakeStorage({
      get: async () => ({ ...baseToken, accessToken: "newer", version: "v2" }),
    });

    await expect(refreshAndStore(baseToken, storage)).resolves.toBe("newer");
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    expect(isRefreshBackedOff(baseToken.connectionId)).toBe(false);
  });
});
