import { setupComponentTest } from "../../../test/setup";
setupComponentTest();

import * as realRouter from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import * as realV8 from "@/hooks/use-blocks-v8-project";
import * as realRoute from "@/hooks/use-destination-route";
import * as realEntitlements from "@/hooks/use-entitlements";
import * as realSdk from "@/sdk";
import * as realDecofile from "./use-decofile";
import * as realMeta from "./use-live-meta";

const session = {
  view: "site-editor",
  mainpanel: undefined as boolean | undefined,
  blocksV8: false,
  hasCms: true,
};
let state = session;
let reads: { content: unknown; schema: unknown };

const modules = {
  "@tanstack/react-router": { ...realRouter },
  "@/hooks/use-blocks-v8-project": { ...realV8 },
  "@/hooks/use-destination-route": { ...realRoute },
  "@/hooks/use-entitlements": { ...realEntitlements },
  "@/sdk": { ...realSdk },
  "./use-decofile": { ...realDecofile },
  "./use-live-meta": { ...realMeta },
};
afterAll(() => {
  for (const [path, real] of Object.entries(modules)) {
    mock.module(path, () => real);
  }
});

mock.module("@tanstack/react-router", () => ({
  ...modules["@tanstack/react-router"],
  useSearch: () => ({ mainpanel: state.mainpanel }),
}));
mock.module("@/hooks/use-blocks-v8-project", () => ({
  ...modules["@/hooks/use-blocks-v8-project"],
  useBlocksV8Project: () => state.blocksV8,
}));
mock.module("@/hooks/use-destination-route", () => ({
  ...modules["@/hooks/use-destination-route"],
  useActivePanelSegment: () => state.view,
}));
mock.module("@/hooks/use-entitlements", () => ({
  ...modules["@/hooks/use-entitlements"],
  useFeature: () => state.hasCms,
}));
mock.module("@/sdk", () => ({
  ...modules["@/sdk"],
  useProjectContext: () => ({ org: { slug: "acme" } }),
}));
mock.module("./use-decofile", () => ({
  ...modules["./use-decofile"],
  useDecofile: (params: unknown) => {
    reads.content = params;
  },
}));
mock.module("./use-live-meta", () => ({
  ...modules["./use-live-meta"],
  useLiveMeta: (params: unknown) => {
    reads.schema = params;
  },
}));

const { ReadContentAhead } = await import("./read-content-ahead");

function readsFor(change: Partial<typeof session>) {
  state = { ...session, ...change };
  render(<ReadContentAhead virtualMcpId="p1" branch="draft" threadId="t1" />);
  return reads;
}

beforeEach(() => {
  reads = { content: undefined, schema: undefined };
});

const DRAFT = {
  orgSlug: "acme",
  virtualMcpId: "p1",
  branch: "draft",
  threadId: "t1",
};

test.each(["site-editor", "content"])("reads the draft on %s", (view) => {
  expect(readsFor({ view })).toEqual({ content: DRAFT, schema: DRAFT });
});

test.each([
  ["another view", { view: "code" }],
  ["a closed main panel", { mainpanel: false }],
  ["a Blocks v8 site", { blocksV8: true }],
  ["a plan without the CMS", { hasCms: false }],
])("reads nothing on %s", (_, change) => {
  expect(readsFor(change)).toEqual({ content: undefined, schema: undefined });
});
