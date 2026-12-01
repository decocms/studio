import { createContext, type ReactNode, useContext, useState } from "react";

/**
 * Store for the expand/collapse state of `ObjectField` groups, keyed by field
 * path.
 *
 * `ObjectField` renders each object-type prop as a collapsible group. Its open
 * state used to live in local `useState`, but drilling into an array item
 * narrows `SchemaForm`'s `visibleKeys` to the active field, unmounting every
 * sibling group and destroying that state — so returning via the breadcrumb
 * collapsed everything the user had opened. Hoisting the state here, above the
 * drill-in/out boundary, keeps it alive across navigation. The provider is
 * created by the outermost `SchemaForm`, so it resets when the form remounts
 * (its `formResetKey`), unless the form's owner hands it a `store` that
 * outlives the remount: the section editor does, so re-reading the open
 * section keeps the groups the user opened.
 */
export interface ObjectFieldExpansionStore {
  isExpanded: (path: string) => boolean;
  toggle: (path: string) => void;
}

const ObjectFieldExpansionContext =
  createContext<ObjectFieldExpansionStore | null>(null);

/** `expanded` with `path` opened, or closed if it was open. */
export function togglePath(
  expanded: ReadonlySet<string>,
  path: string,
): ReadonlySet<string> {
  const next = new Set(expanded);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  return next;
}

export function ObjectFieldExpansionProvider({
  children,
  store: ownerStore,
  initialExpanded,
}: {
  children: ReactNode;
  /** State kept by the form's owner, to survive the form's remount. */
  store?: ObjectFieldExpansionStore;
  /** Without a `store`: paths open on mount; the user's toggles own the state afterwards. */
  initialExpanded?: readonly string[];
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(initialExpanded),
  );
  const store: ObjectFieldExpansionStore = ownerStore ?? {
    isExpanded: (path) => expanded.has(path),
    toggle: (path) => setExpanded((prev) => togglePath(prev, path)),
  };
  return (
    <ObjectFieldExpansionContext.Provider value={store}>
      {children}
    </ObjectFieldExpansionContext.Provider>
  );
}

/** True when an enclosing `SchemaForm` already provides an expansion store. */
export function useHasObjectFieldExpansion(): boolean {
  return useContext(ObjectFieldExpansionContext) !== null;
}

/** The nearest expansion store, or `null` when rendered without a provider. */
export function useObjectFieldExpansion(): ObjectFieldExpansionStore | null {
  return useContext(ObjectFieldExpansionContext);
}
