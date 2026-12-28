import { useDeferredValue, useRef, useState } from "react";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@decocms/ui/components/command.tsx";
import type {
  GlobalSectionEntry,
  PageEntry,
} from "@/components/sections-editor/page-list";
import type { SavedRunnableEntry } from "@/components/sandbox/content/runnable-catalog";
import { useT } from "@/i18n/use-t.ts";
import {
  filterPagePickerEntries,
  limitPagePickerEntries,
  PAGE_PICKER_GROUP_LIMIT,
  type PagePickerEntries,
} from "./page-picker-filter";

/**
 * The page picker's search and list. Its search lives here, not in Preview,
 * so a keystroke re-renders this list alone instead of the whole preview and
 * the Blocks panel beside it; the list follows the input as a deferred value,
 * so typing stays immediate while a large site's list catches up. Each group
 * renders a bounded number of rows (see PAGE_PICKER_GROUP_LIMIT).
 */
export function PagePickerList({
  entries,
  currentValue,
  onSelectPage,
  onSelectRoute,
  onSelectSection,
  onSelectLoader,
}: {
  entries: PagePickerEntries;
  /** `kind:key` of the entry the preview shows, highlighted when it opens. */
  currentValue: string | undefined;
  onSelectPage: (page: PageEntry) => void;
  onSelectRoute: (route: string) => void;
  onSelectSection: (section: GlobalSectionEntry) => void;
  onSelectLoader: (loader: SavedRunnableEntry) => void;
}) {
  const t = useT();
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const listRef = useRef<HTMLDivElement>(null);
  const { shown, hidden } = limitPagePickerEntries(
    filterPagePickerEntries(entries, deferredSearch),
    PAGE_PICKER_GROUP_LIMIT,
    currentValue,
  );
  const nothingToPick =
    entries.pages.length === 0 &&
    entries.routes.length === 0 &&
    entries.globalSections.length === 0 &&
    entries.globalLoaders.length === 0;

  return (
    <Command shouldFilter={false} defaultValue={currentValue}>
      <CommandInput
        value={search}
        onValueChange={(value) => {
          setSearch(value);
          // cmdk skips scrolling when the highlighted item is unchanged.
          listRef.current?.scrollTo({ top: 0 });
        }}
        placeholder={t("sandbox.preview.searchPagesAndComponents")}
      />
      <CommandList ref={listRef} className="max-h-80">
        <CommandEmpty>
          {nothingToPick
            ? t("sandbox.preview.noPagesFound")
            : t("sandbox.preview.noSearchResults")}
        </CommandEmpty>
        {shown.pages.length > 0 && (
          <CommandGroup>
            {shown.pages.map((page) => (
              <CommandItem
                key={page.key}
                value={`page:${page.key}`}
                aria-current={currentValue === `page:${page.key}` || undefined}
                title={`${page.name} · ${page.path}`}
                onSelect={() => onSelectPage(page)}
                className="gap-3 px-3 py-2.5 aria-[current=true]:bg-accent aria-[current=true]:text-accent-foreground"
              >
                <span className="min-w-0 flex-1 truncate text-sm">
                  {page.name}
                </span>
                <span className="min-w-0 max-w-1/2 truncate text-right font-mono text-xs text-muted-foreground">
                  {page.path}
                </span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {shown.routes.length > 0 && (
          <CommandGroup heading={t("sandbox.preview.siteRoutes")}>
            {shown.routes.map((route) => (
              <CommandItem
                key={route}
                value={`route:${route}`}
                aria-current={currentValue === `route:${route}` || undefined}
                title={route}
                onSelect={() => onSelectRoute(route)}
                className="px-3 py-2.5 aria-[current=true]:bg-accent aria-[current=true]:text-accent-foreground"
              >
                <span className="min-w-0 flex-1 truncate font-mono text-xs">
                  {route}
                </span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {shown.globalSections.length > 0 && (
          <CommandGroup heading={t("sandbox.preview.globalComponents")}>
            {shown.globalSections.map((section) => (
              <CommandItem
                key={section.key}
                value={`section:${section.key}`}
                aria-current={
                  currentValue === `section:${section.key}` || undefined
                }
                className="aria-[current=true]:bg-accent aria-[current=true]:text-accent-foreground"
                onSelect={() => onSelectSection(section)}
              >
                <span className="truncate">{section.name}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {shown.globalLoaders.length > 0 && (
          <CommandGroup heading={t("sandbox.preview.globalLoaders")}>
            {shown.globalLoaders.map((loader) => (
              <CommandItem
                key={loader.key}
                value={`loader:${loader.key}`}
                aria-current={
                  currentValue === `loader:${loader.key}` || undefined
                }
                className="aria-[current=true]:bg-accent aria-[current=true]:text-accent-foreground"
                onSelect={() => onSelectLoader(loader)}
              >
                <span className="truncate">{loader.title}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {hidden > 0 && (
          <p className="px-3 py-2.5 text-xs text-muted-foreground">
            {t("sandbox.preview.moreResultsHint", { count: hidden })}
          </p>
        )}
      </CommandList>
    </Command>
  );
}
