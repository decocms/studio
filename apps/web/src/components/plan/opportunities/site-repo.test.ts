import { describe, expect, test } from "bun:test";
import {
  codeRepoOf,
  currentRepo,
  findLinkedRepo,
  repoLabel,
} from "./site-repo.ts";

const github = {
  id: "repo_gh",
  host: "github.com",
  path: "acme/loja",
  webUrl: "https://github.com/acme/loja",
};
const gitlab = {
  id: "repo_gl",
  host: "gitlab.com",
  path: "grupo/sub/loja",
  webUrl: "https://gitlab.com/grupo/sub/loja",
};
const profile = { domain: "www.loja.example" };

describe("codeRepoOf", () => {
  test("owner/name on GitHub, the URL elsewhere", () => {
    expect(codeRepoOf(github)).toBe("acme/loja");
    expect(codeRepoOf(gitlab)).toBe("https://gitlab.com/grupo/sub/loja");
  });
});

describe("repoLabel", () => {
  test("drops the protocol, .git and github.com", () => {
    expect(repoLabel("https://github.com/acme/loja.git")).toBe("acme/loja");
    expect(repoLabel("acme/loja")).toBe("acme/loja");
    expect(repoLabel("https://gitlab.com/grupo/loja/")).toBe(
      "gitlab.com/grupo/loja",
    );
  });
});

describe("findLinkedRepo", () => {
  test("matches what was saved, in any case or form", () => {
    expect(findLinkedRepo("ACME/Loja", [gitlab, github])?.id).toBe("repo_gh");
    expect(
      findLinkedRepo("https://github.com/acme/loja.git", [github])?.id,
    ).toBe("repo_gh");
    expect(findLinkedRepo(codeRepoOf(gitlab), [github, gitlab])?.id).toBe(
      "repo_gl",
    );
  });

  test("nothing saved, or a repository the org no longer links", () => {
    expect(findLinkedRepo(null, [github])).toBeUndefined();
    expect(findLinkedRepo("acme/outra", [github])).toBeUndefined();
  });
});

describe("currentRepo", () => {
  test("the picked repository wins over the detected one", () => {
    expect(
      currentRepo({
        ...profile,
        code_repo: "acme/nova",
        sources: { repository: { owner: "acme", name: "antiga" } },
      }),
    ).toEqual({ label: "acme/nova", picked: true });
  });

  test("without a pick, the one on the site's project", () => {
    expect(
      currentRepo({
        ...profile,
        code_repo: null,
        sources: {
          repository: { owner: "grupo", name: "loja", host: "gitlab.com" },
        },
      }),
    ).toEqual({ label: "gitlab.com/grupo/loja", picked: false });
  });

  test("none: the analysis runs without code", () => {
    expect(currentRepo(profile)).toBeNull();
    expect(currentRepo({ ...profile, sources: null })).toBeNull();
  });
});
