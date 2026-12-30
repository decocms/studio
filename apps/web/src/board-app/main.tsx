/**
 * The task board as an MCP app's page: the web's own board, open inside
 * another product. `vite-plugin.ts` builds it, and swaps the modules of
 * the web that need Studio's shell for those of `stand-ins.tsx` and its
 * neighbours.
 */
import "./sandbox";
import "../../index.css";
import type { ReactNode } from "react";
import { PanelLoading } from "@/layouts/main-panel-boundary";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { createBoard } from "./board";
import { connectHost, pageRoot } from "./host";
import { Notice } from "./notice";
import { followHostPreferences, queryClient } from "./preferences";
import { loadSession } from "./studio";

const root = createRoot(pageRoot);

const show = (page: ReactNode) =>
  root.render(
    <QueryClientProvider client={queryClient}>{page}</QueryClientProvider>,
  );

async function open(): Promise<void> {
  show(
    <div className="flex h-dvh">
      <PanelLoading />
    </div>,
  );
  try {
    await loadSession();
    show(createBoard());
  } catch {
    show(<Notice text="taskBoard.app.unavailable" onRetry={open} />);
  }
}

connectHost().then(() => {
  followHostPreferences();
  return open();
});
