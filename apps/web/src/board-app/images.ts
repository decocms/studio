/**
 * The stored images of the cards. This page has no session, so it shows each
 * one from an address that Studio signed for it (apps/api/src/board-app/files.ts).
 */
import { useSyncExternalStore } from "react";
import { storedFileOf } from "@decocms/shared/editor-uploads";
import type { BoardAppImages } from "@decocms/shared/task-board-app";
import { studioOrigin } from "./host";

/** By volume and path. */
const signed = new Map<string, string>();
/** For each signed address so far, the one its card has. */
const addressInCard = new Map<string, string>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

export function rememberImages(images: BoardAppImages): void {
  for (const [file, address] of Object.entries(images)) {
    const path = file.slice(file.indexOf("/") + 1);
    const { pathname } = new URL(address);
    const read = pathname.replace(/image\/[^/]+$/, "read");
    signed.set(file, address);
    addressInCard.set(address, `${read}?${new URLSearchParams({ path })}`);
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

/**
 * What a card is saved with. An image copied from one card and pasted in
 * another brings its signed address, which expires.
 */
export function withoutSignedImages(json: string): string {
  let result = json;
  for (const [address, inCard] of addressInCard) {
    result = result.replaceAll(address, inCard);
  }
  return result;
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
    const file = storedFileOf(addressInCard.get(src) ?? src, studioOrigin);
    return file ? signed.get(`${file.volume}/${file.path}`) : undefined;
  });
