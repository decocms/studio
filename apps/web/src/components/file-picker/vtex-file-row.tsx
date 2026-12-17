import { useState } from "react";
import { Trash01 } from "@untitledui/icons";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@decocms/ui/components/alert-dialog.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import { useT } from "@/i18n/use-t.ts";
import { useVtexMediaDelete } from "@/hooks/use-file-picker";
import { basename } from "./asset-utils";

/**
 * The field's current file, when Studio stored it in the store's VTEX: the one
 * place it can be deleted, after a confirmation. Deleting also clears the
 * field; other pages that use the file lose it too.
 */
export function VtexFileRow({
  url,
  virtualMcpId,
  onDeleted,
}: {
  url: string;
  virtualMcpId: string;
  onDeleted: () => void;
}) {
  const t = useT();
  const remove = useVtexMediaDelete();
  const [confirming, setConfirming] = useState(false);
  const name = basename(new URL(url).pathname);

  function handleDelete() {
    remove.mutate(
      { virtualMcpId, url },
      {
        onSuccess: (result) => {
          toast.success(
            result === "not_found"
              ? t("filePicker.vtexDelete.alreadyGone")
              : t("filePicker.vtexDelete.deleted"),
          );
          onDeleted();
        },
        onError: (err) =>
          toast.error(t("filePicker.vtexDelete.failed"), {
            description: err.message,
          }),
      },
    );
  }

  return (
    <div className="flex items-center gap-3 rounded-lg border border-border/60 px-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="text-xs text-muted-foreground">
          {t("filePicker.vtexDelete.current")}
        </p>
        <p className="truncate text-sm font-medium" title={url}>
          {name}
        </p>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={remove.isPending}
        onClick={() => setConfirming(true)}
        className="shrink-0 text-destructive hover:text-destructive"
      >
        {remove.isPending ? (
          <Spinner className="size-3.5" />
        ) : (
          <Trash01 size={14} />
        )}
        {t("filePicker.vtexDelete.action")}
      </Button>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("filePicker.vtexDelete.title")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("filePicker.vtexDelete.warning", { name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("filePicker.vtexDelete.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={handleDelete} variant="destructive">
              {t("filePicker.vtexDelete.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
