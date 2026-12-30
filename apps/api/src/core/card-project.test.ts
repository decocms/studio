import { describe, expect, it } from "bun:test";
import { getDecopilotId } from "@decocms/shared/sdk";
import { cardProjectFinder } from "./card-project";

const project = (id: string, repo?: string) => {
  const [owner = "", name = ""] = repo?.split("/") ?? [];
  return {
    id,
    metadata: {
      repository: repo
        ? { url: `https://github.com/${repo}`, owner, name }
        : null,
    },
  };
};

const projectOf = cardProjectFinder([
  project("vir_site", "acme/site"),
  project("vir_store", "acme/mono"),
  project("vir_checkout", "acme/mono"),
  project("vir_notes"),
  project(getDecopilotId("org")),
]);

const card = (fields: {
  virtualMcpId?: string | null;
  repo?: string | null;
  threads?: { virtualMcpId: string | null }[];
}) => ({ virtualMcpId: null, repo: null, threads: [], ...fields });

describe("cardProjectFinder", () => {
  it("goes by the stamp first, then by a linked thread", () => {
    const threads = [{ virtualMcpId: null }, { virtualMcpId: "vir_notes" }];
    expect(
      projectOf(
        card({ virtualMcpId: "vir_store", repo: "acme/site", threads }),
      ),
    ).toBe("vir_store");
    expect(projectOf(card({ repo: "acme/site", threads }))).toBe("vir_notes");
  });

  it("goes by the repository only when one project has it", () => {
    expect(projectOf(card({ repo: " Acme/Site " }))).toBe("vir_site");
    expect(projectOf(card({ repo: "acme/mono" }))).toBeNull();
    expect(projectOf(card({ repo: "vir_notes" }))).toBe("vir_notes");
  });

  it("finds none for a card that names no project of the organization", () => {
    expect(projectOf(card({}))).toBeNull();
    expect(
      projectOf(
        card({
          virtualMcpId: "vir_deleted",
          threads: [{ virtualMcpId: getDecopilotId("org") }],
        }),
      ),
    ).toBeNull();
  });
});
