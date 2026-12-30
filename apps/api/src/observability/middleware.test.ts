import { describe, expect, it } from "bun:test";
import { withoutUrlSecrets } from "./middleware";

describe("withoutUrlSecrets", () => {
  it("takes tokens and a WordPress password out of the URL", () => {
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
        "https://s.example/login?next=%2Fconnect-app%2Facme%2Fconn_1%3Fclaim%3Dchc_se-cr_et%26takeover%3Dtrue",
        "https://s.example/login?next=%2Fconnect-app%2Facme%2Fconn_1%3Fclaim%3D:claim%26takeover%3Dtrue",
      ],
      [
        "https://s.example/api/acme/wordpress/callback?state=s&site_url=https%3A%2F%2Fwp.example&user_login=ed&password=abcd+efgh",
        "https://s.example/api/acme/wordpress/callback?state=s&site_url=https%3A%2F%2Fwp.example&user_login=ed&password=%3Apassword",
      ],
      [
        "https://s.example/api/acme/fs/uploads/upload/abc.def",
        "https://s.example/api/acme/fs/uploads/upload/:token",
      ],
      [
        "https://s.example/api/acme/fs/uploads/image/abc.def",
        "https://s.example/api/acme/fs/uploads/image/:token",
      ],
      [
        "https://s.example/api/acme/tools/X?y=1",
        "https://s.example/api/acme/tools/X?y=1",
      ],
    ] as const) {
      expect(withoutUrlSecrets(raw).href).toBe(safe);
    }
  });
});
