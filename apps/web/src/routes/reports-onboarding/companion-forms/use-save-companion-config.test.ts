import { describe, expect, it } from "bun:test";
import { companionStateToSave } from "./use-save-companion-config.ts";

describe("companionStateToSave", () => {
  it("lays the values over the stored state, keeping what they don't name", () => {
    expect(
      companionStateToSave(
        { storeDomain: "old.example.com", apiVersion: "2026-01" },
        { storeDomain: "new.example.com" },
      ),
    ).toEqual({ storeDomain: "new.example.com", apiVersion: "2026-01" });
  });

  it("starts from nothing when nothing is stored", () => {
    expect(companionStateToSave(null, { accountName: "store" })).toEqual({
      accountName: "store",
    });
  });

  it("drops the removed keys, stored or just given", () => {
    expect(
      companionStateToSave(
        { storeDomain: "store.example.com", clientId: "a", clientSecret: "b" },
        { storeDomain: "store.example.com", clientId: "c" },
        ["clientId", "clientSecret", "neverThere"],
      ),
    ).toEqual({ storeDomain: "store.example.com" });
  });

  it("leaves the stored state itself untouched", () => {
    const stored = { clientId: "a" };
    companionStateToSave(stored, {}, ["clientId"]);
    expect(stored).toEqual({ clientId: "a" });
  });
});
