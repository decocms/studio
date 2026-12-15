import { type FormEvent, useState } from "react";
import { Spinner } from "@decocms/ui/components/spinner.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@decocms/ui/components/dialog.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { useT } from "@/i18n/use-t.ts";

/**
 * Renames a page variant by saving its matcher as a global block and pointing
 * the variant rule at that block. Clearing the input inlines the matcher again.
 */
export function VariantRenameDialog({
  open,
  initialName,
  autoLabel,
  campaign,
  isPending = false,
  onSubmit,
  onOpenChange,
}: {
  open: boolean;
  initialName: string;
  autoLabel: string;
  /** The campaign the variant shows with, when its rule names one. */
  campaign?: string;
  isPending?: boolean;
  onSubmit: (name: string) => void | Promise<void>;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const [name, setName] = useState(initialName);
  const [prevOpen, setPrevOpen] = useState(open);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setName(initialName);
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !isPending) {
      onOpenChange(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isPending) return;
    await onSubmit(name.trim());
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              {t("sectionsEditor.variantRenameDialog.title")}
            </DialogTitle>
            <DialogDescription>
              {campaign !== undefined
                ? t("sectionsEditor.variantRenameDialog.campaignDescription", {
                    campaign,
                  })
                : t("sectionsEditor.variantRenameDialog.description", {
                    fallback:
                      autoLabel ||
                      t("sectionsEditor.variantRenameDialog.defaultFallback"),
                  })}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5 py-4">
            <label
              htmlFor="variant-rename-name"
              className="text-xs font-medium text-muted-foreground"
            >
              {t("sectionsEditor.variantRenameDialog.nameLabel")}
            </label>
            <Input
              id="variant-rename-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={autoLabel}
              autoFocus
              disabled={isPending}
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isPending}
            >
              {t("sectionsEditor.variantRenameDialog.cancel")}
            </Button>
            <Button type="submit" disabled={isPending}>
              {isPending ? (
                <>
                  <Spinner className="size-3.5" />
                  {t("sectionsEditor.variantRenameDialog.saving")}
                </>
              ) : (
                t("sectionsEditor.variantRenameDialog.save")
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
