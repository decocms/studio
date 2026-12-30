/**
 * The stored images of the cards. This page has no session, so it shows each
 * one from an address that Studio signed for it (apps/api/src/board-app/files.ts).
 */
import { useSyncExternalStore } from "react";
import { storedFileOf } from "@decocms/shared/editor-uploads";
import type { BoardAppImages } from "@decocms/shared/task-board-app";
import { studioOrigin } from "./host";
import { signedFileOf } from "./image-address";

/** By volume and path. */
const signed = new Map<string, string>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

export function rememberImages(images: BoardAppImages): void {
  for (const [file, address] of Object.entries(images)) {
    signed.set(file, address);
  }
  notify();
}

/** An address that shows nothing has expired, or its file is gone. */
export function forgetImage(address: string): void {
  for (const [file, current] of signed) {
    if (current === address) signed.delete(file);
  }
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The address that shows the image at `src`, or undefined without one. */
export const useSignedImage = (src: string | undefined): string | undefined =>
  useSyncExternalStore(subscribe, () => {
    if (!src) return undefined;
    const file =
      storedFileOf(src, studioOrigin) ?? signedFileOf(src, studioOrigin);
    return file ? signed.get(`${file.volume}/${file.path}`) : undefined;
  });
