import { describe, expect, test } from "bun:test";
import { runAccessFor } from "./run-access";

describe("runAccessFor", () => {
  const organization = {
    id: "org_example",
    slug: "example-org",
    name: "Example Org",
  };
  const host = { ...organization, fs: "write" as const };

  // The run class each trigger stamps on `runMetadata`. A channel message
  // reaches a run as a chat by the org's bot member, or as a card opened for
  // the conversation, which runs like any board card.
  test.each([
    ["chat", undefined],
    ["channel chat", undefined],
    ["board task", "new_task"],
    ["channel card", "new_task"],
    ["automation", "new_task"],
    ["reviewer", "reviewer"],
    ["retry", "retry"],
  ])(
    "a %s run gets its host org alone, with no conversation scope",
    (_trigger, runClass) => {
      const access = runAccessFor({
        organization,
        runClass,
        threadId: "thrd_example",
      });
      expect(access).toEqual({ host, orgs: [host] });
      expect(access.orgs[0]).toBe(access.host);
      expect(access).not.toHaveProperty("conversations");
    },
  );

  test("takes only the org's identity off the context", () => {
    const access = runAccessFor({
      organization: { ...organization, role: "owner" } as typeof organization,
      runClass: undefined,
      threadId: "thrd_example",
    });
    expect(access.host).toEqual(host);
  });

  test("an org without a slug stays without one", () => {
    const access = runAccessFor({
      organization: { id: "org_example" },
      runClass: undefined,
      threadId: "thrd_example",
    });
    expect(access.host.id).toBe("org_example");
    expect(access.host.slug).toBeUndefined();
  });
});
