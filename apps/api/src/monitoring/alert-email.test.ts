import { describe, expect, it } from "bun:test";
import { buildAlertEmail } from "./alert-email";

const opts = {
  orgName: "Animale",
  orgSlug: "animale",
  baseUrl: "https://studio.example",
};

describe("buildAlertEmail", () => {
  it("titles one alert's email with the alert and links its chart", () => {
    const { subject, html } = buildAlertEmail(
      [
        {
          title: "Failed checkouts at Animale: 40 in an hour vs 8 expected",
          body: "Failed checkouts: 40 between 10:00 and 11:00 vs 8 expected.",
          link: "/animale/monitoring?view=stores",
        },
      ],
      opts,
    );
    expect(subject).toBe(
      "Animale: Failed checkouts at Animale: 40 in an hour vs 8 expected",
    );
    expect(html).toContain(
      'href="https://studio.example/animale/monitoring?view=stores"',
    );
    expect(html).toContain(
      "https://studio.example/animale/monitoring?view=alerts",
    );
  });

  it("counts several alerts and escapes what a store name carries", () => {
    const { subject, html } = buildAlertEmail(
      [
        { title: "Orders at <b>A&B</b> are 80 % below", body: "", link: null },
        { title: "Visitors dropped", body: "", link: null },
      ],
      opts,
    );
    expect(subject).toBe("Animale: 2 new alerts");
    expect(html).toContain("&lt;b&gt;A&amp;B&lt;/b&gt;");
    expect(html).not.toContain("<b>A&B</b>");
    expect(html).not.toContain("Open the chart");
  });
});
