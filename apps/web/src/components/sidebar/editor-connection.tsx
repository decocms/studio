/** Editor v8 only: the org's deco Editor connection, for the sidebar rows that
 *  open the Editor MCP App (see `editor-app-routes.ts`). Render it only with
 *  the current project's "Editor v8" on.
 *
 *  The built-in Editor connection wins over a manually added one: it needs no
 *  OAuth, so it never shows "Needs authorization". Without it the connection
 *  list suspends, so `children(undefined)` (the native rows) stands in while
 *  it loads. */

import { Suspense, type ReactNode } from "react";
import { usePublicConfigOptional } from "@/hooks/use-public-config";
import { useConnections, useProjectContext } from "@/sdk";
import {
  findEditorConnection,
  wellKnownEditorConnection,
} from "./editor-app-routes";

type Render = (editorConnectionId: string | null | undefined) => ReactNode;

export function WithEditorConnection({ children }: { children: Render }) {
  const { org } = useProjectContext();
  const origins = usePublicConfigOptional()?.mcpAppUrlOrigins;
  const wellKnown = wellKnownEditorConnection(org.id, origins);
  if (wellKnown) return children(wellKnown);
  return (
    <Suspense fallback={children(undefined)}>
      <FoundEditorConnection>{children}</FoundEditorConnection>
    </Suspense>
  );
}

function FoundEditorConnection({ children }: { children: Render }) {
  const connections = useConnections();
  const origins = usePublicConfigOptional()?.mcpAppUrlOrigins;
  return children(findEditorConnection(connections, origins));
}
