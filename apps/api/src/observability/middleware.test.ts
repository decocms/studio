import { describe, expect, it } from "bun:test";
import { withoutUrlSecrets } from "./middleware";

describe("withoutUrlSecrets", () => {
  it("takes a connect link's token and a WordPress password out of the URL", () => {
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
        "https://s.example/api/acme/wordpress/callback?state=s&site_url=https%3A%2F%2Fwp.example&user_login=ed&password=abcd+efgh",
        "https://s.example/api/acme/wordpress/callback?state=s&site_url=https%3A%2F%2Fwp.example&user_login=ed&password=%3Apassword",
      ],
      [
        "https://s.example/api/_jira/webhook/jw_secret",
        "https://s.example/api/_jira/webhook/:secret",
      ],
      [
        "https://s.example/api/_jira/attachments/tok.en?x=1",
        "https://s.example/api/_jira/attachments/:secret?x=1",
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
