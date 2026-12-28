/**
 * OutputFileRow — one thread-output file: icon, name, hover download,
 * "Open" button → file-preview main-panel tab. Shared by the floating
 * "Files in this task" panel and the per-turn rows under the producing
 * assistant message, so the two surfaces stay visually identical.
 */

import { useT } from "@/i18n/use-t.ts";
import { Button } from "@decocms/ui/components/button.tsx";
import { Download01 } from "@untitledui/icons";
import { FileTypeIcon } from "@/components/file-type-icon";
import { downloadHref } from "@/hooks/use-org-fs";
import { formatFileTabId } from "@/layouts/main-panel-tabs/tab-id";
import { usePanelNavigate } from "@/layouts/main-panel-tabs/use-panel-navigate";
import type { ThreadOutput } from "./use-thread-outputs.ts";

export function OutputFileRow({ file }: { file: ThreadOutput }) {
  const t = useT();
  const { openPanel } = usePanelNavigate();
  const open = () => openPanel(formatFileTabId(file.key));

  return (
    <div className="group flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2">
      <FileTypeIcon filename={file.filename} className="h-5 w-4 shrink-0" />
      <button
        type="button"
        onClick={open}
        className="min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground hover:underline"
        title={file.filename}
      >
        {file.filename}
      </button>
      <a
        href={downloadHref(file.downloadUrl)}
        download={file.filename}
        className="hidden shrink-0 text-muted-foreground hover:text-foreground group-hover:block group-focus-within:block"
        title={t("chat.outputFileRow.download")}
        aria-label={t("chat.outputFileRow.downloadFile", {
          filename: file.filename,
        })}
      >
        <Download01 className="size-3.5" />
      </a>
      <Button
        variant="outline"
        size="sm"
        className="h-7 shrink-0 px-2.5 text-xs"
        onClick={open}
      >
        {t("chat.outputFileRow.open")}
      </Button>
    </div>
  );
}
