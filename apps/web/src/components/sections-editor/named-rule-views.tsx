import { createContext, type ReactNode, useContext } from "react";
import type { NamedRuleKind } from "./named-rules";

/**
 * Where the site's tests and campaigns are managed: the Experiments tab and
 * the Calendar (campaigns) view. The content browser and the site
 * editor provide it; without it the rows show no link.
 */
export interface NamedRuleViews {
  /** Opens the kind's view, on `name` when given. */
  open: (kind: NamedRuleKind, name?: string) => void;
}

const NamedRuleViewsContext = createContext<NamedRuleViews | null>(null);

export function NamedRuleViewsProvider({
  value,
  children,
}: {
  value: NamedRuleViews;
  children: ReactNode;
}) {
  return (
    <NamedRuleViewsContext.Provider value={value}>
      {children}
    </NamedRuleViewsContext.Provider>
  );
}

export function useNamedRuleViews(): NamedRuleViews | null {
  return useContext(NamedRuleViewsContext);
}
