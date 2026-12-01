import { setupComponentTest } from "../../../../test/setup";
setupComponentTest();

import { describe, expect, mock, test } from "bun:test";
import { fireEvent, render, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  ContentEntry,
  ContentType,
  ContentTypeTree,
} from "./content-types";
import { ContentTypesTable } from "./content-types-table";

const entry = (
  key: string,
  status: ContentEntry["status"],
  path: string,
): ContentEntry => ({
  key,
  block: { __resolveType: "page", name: key, path, sections: [] },
  status,
});
const pages: ContentType = {
  id: "page",
  group: "pages",
  title: "Pages",
  entries: [
    entry("Home", "published", "/"),
    entry("About", "changed", "/about"),
    entry("Gone", "deleted", "/gone"),
  ],
  changed: 2,
};
const tree: ContentTypeTree = {
  pages,
  redirects: null,
  collections: [pages],
  singletons: [],
  all: [pages],
  settings: null,
  changed: [],
  statusKnown: true,
};

function setup() {
  const onOpen = mock();
  const onRestore = mock();
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <ContentTypesTable
        tree={tree}
        type={pages}
        onOpen={onOpen}
        onRestore={onRestore}
        restoring={null}
      />
    </QueryClientProvider>,
  );
  const row = (name: string) =>
    view.getByText(name).closest("tr") as HTMLElement;
  return { view, row, onOpen, onRestore };
}

describe("ContentTypesTable", () => {
  test("a row opens its entry by click and by keyboard", () => {
    const { row, onOpen } = setup();
    fireEvent.click(row("Home"));
    fireEvent.keyDown(row("About"), { key: "Enter" });
    expect(onOpen.mock.calls.map(([, e]) => e.key)).toEqual(["Home", "About"]);
  });

  test("a deleted row doesn't open; its Restore restores it", () => {
    const { row, onOpen, onRestore } = setup();
    fireEvent.click(row("Gone"));
    const restore = within(row("Gone")).getByRole("button", {
      name: "Restore",
    });
    fireEvent.keyDown(restore, { key: "Enter" });
    fireEvent.click(restore);
    expect(onOpen).not.toHaveBeenCalled();
    expect(onRestore.mock.calls.map(([e]) => e.key)).toEqual(["Gone"]);
  });

  test("a deleted row isn't a button and takes no focus", () => {
    const { row } = setup();
    expect(row("Gone").getAttribute("role")).toBeNull();
    expect(row("Gone").hasAttribute("tabindex")).toBe(false);
    expect(row("Home").getAttribute("role")).toBe("button");
  });

  test("Changed lists only what the draft changes", () => {
    const { view } = setup();
    fireEvent.click(view.getByRole("radio", { name: /Changed/ }));
    expect(view.queryByText("Home")).toBeNull();
    expect(view.getByText("About")).toBeTruthy();
  });

  test('"/" focuses the search', () => {
    const { view } = setup();
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(
      view.getByPlaceholderText("Search pages"),
    );
  });

  test("Changes in draft names the CMS block Settings", () => {
    const cmsEntry: ContentEntry = {
      key: "CMS",
      block: { __resolveType: "cms-settings" },
      status: "changed",
    };
    const settings: ContentType = {
      id: "cms-settings",
      group: "content",
      title: "Settings",
      entries: [cmsEntry],
      changed: 1,
    };
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <ContentTypesTable
          tree={{
            ...tree,
            settings,
            changed: [{ type: settings, entry: cmsEntry }],
          }}
          type={null}
          onOpen={() => {}}
          onRestore={() => {}}
          restoring={null}
        />
      </QueryClientProvider>,
    );
    expect(view.queryByText("CMS")).toBeNull();
    expect(view.getAllByText("Settings").length).toBeGreaterThan(0);
  });

  test("a truncated redirect path shows in full on hover", () => {
    const from = "/a/very/long/source/path/that/would/push/columns/off/screen";
    const to = "/a/very/long/destination/path?with=query&params=too";
    const redirects: ContentType = {
      id: "redirect",
      group: "redirects",
      title: "Redirects",
      entries: [
        {
          key: "r1",
          block: { __resolveType: "redirect", from, to, permanent: true },
          status: "published",
        },
      ],
      changed: 0,
    };
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <ContentTypesTable
          tree={{ ...tree, redirects, all: [pages, redirects] }}
          type={redirects}
          onOpen={() => {}}
          onRestore={() => {}}
          restoring={null}
        />
      </QueryClientProvider>,
    );
    for (const path of [from, to]) {
      const cell = view.getByText(path).closest("td") as HTMLElement;
      expect(cell.querySelector(`[title="${path}"]`)).toBeTruthy();
    }
    const row = view.getByText(from).closest("tr") as HTMLElement;
    expect(within(row).getByText("Permanent")).toBeTruthy();
  });
});
