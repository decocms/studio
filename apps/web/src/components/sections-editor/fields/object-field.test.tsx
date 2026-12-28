import { setupComponentTest } from "../../../../test/setup";
setupComponentTest();

import { describe, expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import {
  ObjectFieldExpansionProvider,
  type ObjectFieldExpansionStore,
  togglePath,
  useObjectFieldExpansion,
} from "../object-field-expansion";

/**
 * Mirrors how `ObjectField` reads its open state: keyed by field path from the
 * shared store. Rendering "OPEN"/"CLOSED" lets the test observe persistence
 * without the SDK-coupled `ObjectField` (whose tooltip hook suspends on a
 * virtual-MCP query).
 */
function Group({ path }: { path: string }) {
  const expansion = useObjectFieldExpansion();
  return (
    <div>
      <span>{expansion?.isExpanded(path) ? "OPEN" : "CLOSED"}</span>
      <button type="button" onClick={() => expansion?.toggle(path)}>
        toggle
      </button>
    </div>
  );
}

function Harness() {
  const [mounted, setMounted] = useState(true);
  return (
    <ObjectFieldExpansionProvider>
      <button type="button" onClick={() => setMounted((m) => !m)}>
        remount
      </button>
      {mounted && <Group path="sizes" />}
    </ObjectFieldExpansionProvider>
  );
}

describe("ObjectFieldExpansionProvider", () => {
  test("keeps a group's open state across an unmount/remount (drill-in/out)", () => {
    const { getByText, queryByText } = render(<Harness />);

    expect(getByText("CLOSED")).toBeInTheDocument();

    // Expand the group.
    fireEvent.click(getByText("toggle"));
    expect(getByText("OPEN")).toBeInTheDocument();

    // Drilling into an array item unmounts sibling groups.
    fireEvent.click(getByText("remount"));
    expect(queryByText("OPEN")).toBeNull();
    expect(queryByText("CLOSED")).toBeNull();

    // Returning remounts the group — it must still read as expanded.
    fireEvent.click(getByText("remount"));
    expect(getByText("OPEN")).toBeInTheDocument();
  });
});

/**
 * The section editor re-reads the open section (someone else's change, a
 * refused save) by remounting its form, provider included. `owned` hands the
 * provider a store kept above that remount, as the editor does.
 */
function RemountHarness({ owned }: { owned: boolean }) {
  const [formKey, setFormKey] = useState(0);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const store: ObjectFieldExpansionStore = {
    isExpanded: (path) => open.has(path),
    toggle: (path) => setOpen((prev) => togglePath(prev, path)),
  };
  return (
    <>
      <button type="button" onClick={() => setFormKey((k) => k + 1)}>
        re-read
      </button>
      <ObjectFieldExpansionProvider
        key={formKey}
        store={owned ? store : undefined}
      >
        <Group path="advanced" />
      </ObjectFieldExpansionProvider>
    </>
  );
}

describe("ObjectFieldExpansionProvider with a store its owner keeps", () => {
  test("keeps a group open when the form remounts on a re-read", () => {
    const { getByText } = render(<RemountHarness owned />);
    fireEvent.click(getByText("toggle"));
    expect(getByText("OPEN")).toBeInTheDocument();

    fireEvent.click(getByText("re-read"));
    expect(getByText("OPEN")).toBeInTheDocument();
  });

  test("without one, the remount closes the group (and the form loses its place)", () => {
    const { getByText } = render(<RemountHarness owned={false} />);
    fireEvent.click(getByText("toggle"));
    expect(getByText("OPEN")).toBeInTheDocument();

    fireEvent.click(getByText("re-read"));
    expect(getByText("CLOSED")).toBeInTheDocument();
  });
});
