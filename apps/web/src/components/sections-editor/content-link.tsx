import { createContext, useContext } from "react";
import { useParams, useRouter } from "@tanstack/react-router";
import { Link01 } from "@untitledui/icons";
import { toast } from "sonner";
import type { ContentSearchParams } from "@/components/sandbox/content/content-search-params";
import { PROJECT_ROUTE } from "@/hooks/use-destination-route";
import { useT } from "@/i18n/use-t.ts";

export type ContentLinkSearch = Pick<
  ContentSearchParams,
  | "contentPageId"
  | "contentCollection"
  | "contentItem"
  | "contentSection"
  | "contentField"
>;

/**
 * Builds an absolute link that opens the Content tab on `search`. `null`
 * outside a project (the local `deco serve` editor carries its connection in
 * the URL hash, which must not be shared). The link names no thread, like the
 * storefront "." link: whoever opens it gets their own draft session.
 */
export function useContentLink():
  | ((search: ContentLinkSearch) => string)
  | null {
  const router = useRouter();
  const { org, agentId } = useParams({ strict: false }) as {
    org?: string;
    agentId?: string;
  };
  if (!org || !agentId) return null;
  return (search) => {
    const { href } = router.buildLocation({
      to: PROJECT_ROUTE.siteEditorContent,
      params: { org, agentId },
      // Explicitly unset: the shell retains both across navigations, and a
      // shared link should open the recipient's own session, not this one.
      search: { ...search, thread: undefined, sidepanel: undefined },
    });
    return new URL(href, window.location.origin).toString();
  };
}

/** Copies a content link and says so. */
export function useCopyContentLink(): (url: string) => void {
  const t = useT();
  return (url) => {
    navigator.clipboard.writeText(url).then(
      () => toast.success(t("sectionsEditor.contentLink.copied")),
      () => toast.error(t("sectionsEditor.contentLink.copyFailed")),
    );
  };
}

/** The open form's field link builder: field path in, shareable URL out. */
const FieldLinkContext = createContext<((path: string) => string) | null>(null);

export const FieldLinkProvider = FieldLinkContext.Provider;

/**
 * The gutter button beside a form field that copies a link to it. Shown on
 * hover of its own field (not of a field nested inside it) or on keyboard
 * focus; renders nothing where the form has no link builder.
 */
export function CopyFieldLinkButton({ path }: { path: string }) {
  const t = useT();
  const fieldLink = useContext(FieldLinkContext);
  const copy = useCopyContentLink();
  if (!fieldLink) return null;
  // A native title, not a Tooltip: one of these sits beside every field.
  const label = t("sectionsEditor.contentLink.copyFieldLink");
  return (
    <button
      type="button"
      data-field-link=""
      aria-label={label}
      title={label}
      onClick={() => copy(fieldLink(path))}
      className="absolute -left-5 top-1 flex size-5 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100"
    >
      <Link01 size={12} />
    </button>
  );
}
