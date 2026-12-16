import { describe, expect, it } from "bun:test";
import { boardSearchFields, matchesBoardSearch } from "./board-search";

describe("matchesBoardSearch", () => {
  const board = boardSearchFields({
    id: 180,
    name: "quadro EX",
    projectKey: "EX",
    projectName: "Équipe X | Alpha",
  });

  it("matches the project name, which a generated board name lacks", () => {
    expect(matchesBoardSearch(board, "alpha")).toBe(true);
    expect(matchesBoardSearch("quadro EX", "alpha")).toBe(false);
  });

  it("requires every word, in any order, ignoring case and accents", () => {
    expect(matchesBoardSearch(board, "ALPHA equipe")).toBe(true);
    expect(matchesBoardSearch(board, "alpha beta")).toBe(false);
  });

  it("matches the key and the id", () => {
    expect(matchesBoardSearch(board, "ex")).toBe(true);
    expect(matchesBoardSearch(board, "#180")).toBe(true);
  });

  it("keeps everything for a blank search", () => {
    expect(matchesBoardSearch(board, "  ")).toBe(true);
  });
});

describe("boardSearchFields", () => {
  it("skips the fields Jira did not send", () => {
    expect(boardSearchFields({ id: 7, name: "Standalone" })).toBe(
      "Standalone #7",
    );
  });
});
