/**
 * What the board takes from Studio's shell, for a page that has none. Each
 * export replaces the web's one of the same name (see vite-plugin.ts).
 */
import type { ComponentProps } from "react";
import { ImageLightbox as WebImageLightbox } from "@/components/chat/image-lightbox";
import { useT } from "@/i18n/use-t";
import type { TaskBoardItemThread } from "@/layouts/task-board/config";
import { Button } from "@decocms/ui/components/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@decocms/ui/components/dialog.tsx";
import { Image01 } from "@untitledui/icons";
import { openLink } from "./host";
import { forgetImage, useSignedImage } from "./images";
import { boardSession, storeFile } from "./studio";

const openInStudio = (page: string) =>
  openLink(`/${boardSession().organization.slug}/${page}`);

// lib/auth-client.ts
export const authClient = {
  useSession: () => ({ data: { user: boardSession().user } }),
  organization: {
    listMembers: async () => ({
      data: {
        members: boardSession().members.map(({ userId, name, image }) => ({
          userId,
          user: { name, image },
        })),
      },
    }),
  },
};

// lib/posthog-client.ts
export const track = () => {};

// layouts/shell-layout.tsx
export const usePanelActions = () => ({ setTaskId: openInStudio });

// components/chat/store/hooks.tsx: a chat starts in Studio (card-page.tsx).
export const useThreadActions = () => ({ create: () => Promise.reject() });

/** layouts/task-board/task-thread-sheet.tsx: a run's conversation. */
export function TaskThreadSheet({
  thread,
  onClose,
}: {
  thread: TaskBoardItemThread | null;
  onClose: () => void;
}) {
  const open = (element: HTMLElement | null) => {
    if (!element || !thread) return;
    openInStudio(thread.threadId);
    onClose();
  };
  return thread && <span hidden ref={open} />;
}

/** components/repository-import-picker.tsx */
export function RepositoryImportPicker({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("common.repositoryPicker.importFromGitHub")}
          </DialogTitle>
          <DialogDescription>
            {t("taskBoard.app.repositoryNeeded")}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            onClick={() => {
              openInStudio("settings/repositories");
              onOpenChange(false);
            }}
          >
            {t("common.connectLink.openInStudio")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** components/stored-image.tsx: any image without an address for this page is
 *  a link, which opens in Studio. */
export function StoredImage({ src, alt, ...props }: ComponentProps<"img">) {
  const address = useSignedImage(src);
  if (address) {
    return (
      <img
        {...props}
        src={address}
        alt={alt}
        onError={() => forgetImage(address)}
      />
    );
  }
  return (
    <a
      href={src}
      className="inline-flex h-11 max-w-full items-center gap-2 rounded-lg border border-border bg-card pr-12 pl-3 text-sm text-foreground transition-colors hover:bg-accent"
    >
      <Image01 size={16} className="shrink-0 text-muted-foreground" />
      <span className="truncate">{alt}</span>
    </a>
  );
}

/** components/chat/image-lightbox.tsx, around a `StoredImage`. */
export function ImageLightbox({
  src,
  ...props
}: ComponentProps<typeof WebImageLightbox>) {
  const address = useSignedImage(src);
  return address ? (
    <WebImageLightbox {...props} src={address} />
  ) : (
    props.children
  );
}

// components/markdown-editor/store-file.ts
export const useStoreFile = () => storeFile;
