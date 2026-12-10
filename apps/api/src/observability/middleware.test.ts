import { describe, expect, it } from "bun:test";
import { withoutClaimToken } from "./middleware";

describe("withoutClaimToken", () => {
  it("takes a connect link's token out of the path and the query", () => {
    for (const [raw, safe] of [
      [
        "https://s.example/api/_me/channel-claims/chc_secret/sign-in?org=acme",
        "https://s.example/api/_me/channel-claims/:claim/sign-in?org=acme",
      ],
      [
        "https://s.example/api/_me/channel-claims/chc_secret?org=acme",
        "https://s.example/api/_me/channel-claims/:claim?org=acme",
      ],
      [
        "https://s.example/connect-app/acme/conn_1?claim=chc_secret&x=1",
        "https://s.example/connect-app/acme/conn_1?claim=%3Aclaim&x=1",
      ],
      [
        "https://s.example/connect-channel/acme/chc_secret",
        "https://s.example/connect-channel/acme/:claim",
      ],
      [
        "https://s.example/api/acme/tools/X?y=1",
        "https://s.example/api/acme/tools/X?y=1",
      ],
    ] as const) {
      expect(withoutClaimToken(raw).href).toBe(safe);
    }
  });
});
