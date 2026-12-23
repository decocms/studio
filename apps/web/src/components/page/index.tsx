import type { BreadcrumbItem } from "./breadcrumb-model";
import type { ComponentPropsWithoutRef } from "react";
import type { PropsWithChildren } from "react";
import type { ReactNode } from "react";
import { createContext, use } from "react";
import { Button } from "@decocms/ui/components/button.tsx";
import { useT } from "@/i18n/use-t";

import { Panel } from "@/components/panel";
import { cn } from "@decocms/ui/lib/utils.ts";
import { PageBreadcrumbs, PageHeaderBreadcrumbs } from "./breadcrumbs";
import {
  BreadcrumbContribution,
  useBreadcrumbStore,
} from "./breadcrumb-context";

/** Route content. Panel owns the surrounding surface and persistent controls. */
function PageRoot({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      {...props}
      data-slot="page"
      className={cn(
        "flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden",
        className,
      )}
    />
  );
}

/** The scroll owner for document pages. Editors use Panel.Content's canvas instead. */
function PageContent({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      {...props}
      data-slot="page-content"
      className={cn("min-h-0 min-w-0 flex-1 overflow-auto", className)}
    />
  );
}

const CONTAINER_WIDTH = {
  reading: "max-w-[720px]",
  standard: "max-w-5xl",
  wide: "max-w-[1200px]",
  fluid: "max-w-none",
} as const;

/** Pages inside a column with its own toolbar start on that toolbar's edge. */
export const PAGE_INSET = "px-4 md:pl-6 md:pr-8";

const ContainerInset = createContext(false);

function PageContainer({
  className,
  width = "wide",
  ...props
}: ComponentPropsWithoutRef<"div"> & { width?: keyof typeof CONTAINER_WIDTH }) {
  const inset = use(ContainerInset);
  return (
    <div
      {...props}
      data-slot="page-container"
      data-width={width}
      className={cn(
        "w-full",
        inset
          ? cn(PAGE_INSET, "pt-4 pb-8")
          : "mx-auto px-4 py-6 md:px-8 md:py-8",
        CONTAINER_WIDTH[width],
        className,
      )}
    />
  );
}

/** Update the route segment's label without rendering a second current item. */
function PageTitle({
  children,
  actions,
  className,
}: PropsWithChildren<{ actions?: ReactNode; className?: string }>) {
  const store = useBreadcrumbStore();

  return (
    <>
      {store ? (
        <BreadcrumbContribution after="page" parent={{ label: children }} />
      ) : (
        <div
          data-slot="page-title"
          className={cn(
            "flex flex-wrap items-center justify-between gap-3",
            className,
          )}
        >
          <h1 className="min-w-0 text-xl font-medium">{children}</h1>
        </div>
      )}
      {actions && <PageActions>{actions}</PageActions>}
    </>
  );
}

function PageActions({
  children,
  secondary,
}: PropsWithChildren<{ secondary?: ReactNode }>) {
  const content = (
    // One row, one gap: the secondary controls are not a group apart from the
    // primary action, so nothing divides them and nothing spaces them differently.
    <div data-slot="page-actions" className="flex shrink-0 items-center gap-2">
      {secondary}
      {children}
    </div>
  );

  return (
    <Panel.Topbar.Right.Portal fallback={content}>
      {content}
    </Panel.Topbar.Right.Portal>
  );
}

/** Marks a page whose header actions matter more than its title on a phone,
 *  where they share one row with the sidebar toggle: the title gives way. */
function PageActionsFirst() {
  return <span hidden data-slot="page-actions-first" />;
}

/** Routes supply identity; feature pages contribute controls through the panel's slots. */
function PageHeader({
  breadcrumbs,
  scope,
  leading,
  actions,
  navigation,
  trailingActions,
}: {
  breadcrumbs: readonly BreadcrumbItem[];
  /** Follows the breadcrumbs in the browser tab title, e.g. the organization. */
  scope?: string;
  leading?: ReactNode;
  actions?: ReactNode;
  navigation?: ReactNode;
  /** Rendered after every portaled feature action (`Page.Title`'s, a route's
   *  own `actions`) — for a control that must stay the row's rightmost
   *  element regardless of what a feature contributes, like the app-takeover
   *  close button. Most callers want `actions`, not this. */
  trailingActions?: ReactNode;
}) {
  return (
    <>
      <Panel.Topbar
        className="gap-1.5 border-b border-border/60 px-2 sm:gap-3 sm:px-3"
        data-testid="page-header"
      >
        {/* Outside the shrinking region: on a phone, actions that don't fit
            scroll on the right instead of covering the sidebar toggle. */}
        {leading && <div className="contents [&>*]:shrink-0">{leading}</div>}
        <Panel.Topbar.Left
          className={cn(
            "flex-1 gap-2",
            // The toggle still leads the row, so the title keeps its place.
            leading && "[&>nav:first-child]:pl-0",
            // On a page that asks for it, a phone gives the row to the actions:
            // a title cut to one letter reads as a glitch.
            "max-sm:[[data-slot=panel]:has([data-slot=page-actions-first])_&]:hidden",
          )}
        >
          <PageHeaderBreadcrumbs items={breadcrumbs} scope={scope} />
          <Panel.Topbar.Left.Target />
        </Panel.Topbar.Left>
        {/* Scrolls only on a phone; the padding keeps the focus outline inside the scroll box. */}
        <Panel.Topbar.Right className="min-w-0 justify-end-safe gap-2 max-sm:-m-1 max-sm:overflow-x-auto max-sm:p-1 max-sm:[scrollbar-width:none] max-sm:[&::-webkit-scrollbar]:hidden">
          <div className="peer flex min-w-0 items-center gap-2 empty:hidden">
            {actions}
          </div>
          <Panel.Topbar.Right.Target className="flex items-center gap-2 before:hidden before:h-4 before:w-px before:shrink-0 before:bg-border peer-[:not(:empty)]:before:block" />
          {trailingActions}
        </Panel.Topbar.Right>
      </Panel.Topbar>
      <Panel.Toolbar>
        <Panel.Toolbar.Left>
          <div data-toolbar-content="" className="min-w-0 empty:hidden">
            {navigation}
          </div>
          <Panel.Toolbar.Left.Target />
        </Panel.Toolbar.Left>
        <Panel.Toolbar.Center className="max-md:@max-xl/panel-toolbar:order-last max-md:@max-xl/panel-toolbar:basis-full md:min-w-48 md:@max-[22rem]/panel-toolbar:order-last md:@max-[22rem]/panel-toolbar:basis-full [&:not(:has([data-toolbar-content]:not(:empty)))]:hidden">
          <Panel.Toolbar.Center.Target />
        </Panel.Toolbar.Center>
        <Panel.Toolbar.Right>
          <Panel.Toolbar.Right.Target />
        </Panel.Toolbar.Right>
      </Panel.Toolbar>
    </>
  );
}

/** Navigation between views keeps labels visible and scrolls when space is limited. */
function PageTabs({ className, ...props }: ComponentPropsWithoutRef<"nav">) {
  const t = useT();
  return (
    <nav
      aria-label={t("page.views")}
      {...props}
      data-slot="page-tabs"
      className={cn(
        // Asking for overflow-x makes the browser clip the Y axis too, and a
        // selected tab's ring and drop shadow sit OUTSIDE its box. The padding
        // is the room they need; the negative margin gives it back to the
        // layout, so the first tab still starts on the toolbar's column.
        "-m-2 flex min-w-0 items-center gap-1 overflow-x-auto p-2 no-scrollbar",
        className,
      )}
    />
  );
}

function PageTab({
  active,
  asChild = false,
  className,
  ...props
}: ComponentPropsWithoutRef<"button"> & {
  active: boolean;
  asChild?: boolean;
}) {
  return (
    <Button
      asChild={asChild}
      variant="tab"
      size="sm"
      {...props}
      type={asChild ? undefined : "button"}
      aria-current={asChild && active ? "page" : undefined}
      aria-pressed={asChild ? undefined : active}
      data-slot="page-tab"
      className={cn("shrink-0", className)}
    />
  );
}

export const Page = Object.assign(PageRoot, {
  Header: PageHeader,
  Tabs: PageTabs,
  Tab: PageTab,
  Actions: PageActions,
  ActionsFirst: PageActionsFirst,
  Content: PageContent,
  Container: Object.assign(PageContainer, { Inset: ContainerInset }),
  Title: PageTitle,
  Breadcrumbs: PageBreadcrumbs,
});
